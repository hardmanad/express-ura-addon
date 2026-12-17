import { beforeEach, describe, expect, it, vi } from "vitest";
import {
    mergeReceipt, parseReceipts, serializeReceipts, receiptMatchesConnection, RECEIPT_KEY, utf8Size, type ReceiptApi, type SubmissionReceipt
} from "../src/contracts/receipts";
import { GROUPS_KEY, parseGroupReferences, type GroupReferenceApi, type SubmissionGroup } from "../src/contracts/versioning";
import { VersionGroups } from "../src/services/receipts";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";

const state = vi.hoisted(() => ({ api: undefined as (ReceiptApi & GroupReferenceApi) | undefined, values: new Map<string, string>(), rootId: "root" }));
vi.mock("https://express.adobe.com/static/add-on-sdk/sdk.js", () => ({
    RuntimeType: { documentSandbox: "documentSandbox" }
}));
vi.mock("express-document-sdk", () => ({
    editor: { get documentRoot() {
        return { id: state.rootId, addOnData: {
            getItem: (key: string) => state.values.get(key),
            setItem: (key: string, value: string) => { state.values.set(key, value); },
            removeItem: (key: string) => { state.values.delete(key); },
            get remainingQuota() {
                return { sizeInBytes: 3072 - [...state.values].reduce((size, [key, value]) => size + utf8Size(key) + utf8Size(value), 0) };
            }
        } };
    } }
}));
vi.mock("add-on-sdk-document-sandbox", () => ({
    default: { instance: { runtime: { exposeApi: (api: ReceiptApi & GroupReferenceApi) => { state.api = api; } } } }
}));
import "../src/sandbox";

const receipt: SubmissionReceipt = {
    submissionId: "submission", documentId: "document", documentVersionId: "version",
    workfrontHost: "example.my.workfront.adobe.com", fileName: "Campaign.mp4",
    submittedAt: "2026-12-14T12:00:00.000Z", format: "mp4", scope: "currentPage"
};
beforeEach(() => { state.values.clear(); state.rootId = "root"; });

describe("submission group references", () => {
    const reference = { id: "group", workfrontHost: "example.workfront.com" };
    it.each(["remember", "forget"] as const)("guards %s against navigation while the sandbox root is being read", async operation => {
        state.api!.rememberGroup("source", "root", reference);
        const before = state.values.get(GROUPS_KEY);
        const id = vi.fn().mockResolvedValueOnce("source").mockResolvedValueOnce("copy");
        const service = new VersionGroups({
            app: { document: { id } }, instance: { runtime: { apiProxy: async () => state.api } }
        } as AddOnSDKAPI);
        const group: SubmissionGroup = { id: reference.id, sourceDocumentId: "source", projectId: "project",
            projectName: "Project", format: "png", scope: "currentPage", pageCount: 1, revision: 1, files: [] };
        await expect(service[operation](group, reference.workfrontHost)).rejects.toThrow("changed");
        expect(state.values.get(GROUPS_KEY)).toBe(before);
    });
    it("versions tenant group metadata and removes only the exact connection without overwriting legacy or foreign references", () => {
        const tenantConnection = { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" };
        const bound = { ...reference, tenantConnection };
        const other = { ...bound, tenantConnection: { ...tenantConnection, connectionId: "connection-other-aaaaaaaa" } };
        for (const value of [reference, bound, other]) state.api!.rememberGroup("source", "root", value);
        expect(JSON.parse(state.values.get(GROUPS_KEY)!).version).toBe(2);
        expect(parseGroupReferences(state.values.get(GROUPS_KEY), "source")).toEqual([other, bound, reference]);
        state.api!.forgetGroup("source", "root", bound);
        expect(parseGroupReferences(state.values.get(GROUPS_KEY), "source")).toEqual([other, reference]);
        const invalid = JSON.stringify({ version: 3, sourceDocumentId: "source", groups: [bound] });
        state.values.set(GROUPS_KEY, invalid);
        expect(() => state.api!.rememberGroup("source", "root", bound)).toThrow();
        expect(() => state.api!.forgetGroup("source", "root", bound)).toThrow();
        expect(state.values.get(GROUPS_KEY)).toBe(invalid);
    });
    it("forgets only the matching group and removes an empty metadata key without touching other data", () => {
        state.api!.rememberGroup("source", "root", reference);
        state.api!.rememberGroup("source", "root", { ...reference, id: "another-group" });
        state.values.set("other", "keep");
        state.api!.forgetGroup("source", "root", reference);
        expect(parseGroupReferences(state.api!.readGroupReferences().raw, "source").map(item => item.id)).toEqual(["another-group"]);
        state.api!.forgetGroup("source", "root", { ...reference, id: "another-group" });
        expect(state.values.has(GROUPS_KEY)).toBe(false);
        expect(state.values.get("other")).toBe("keep");
    });
    it("keeps group links on navigation, copied-document bindings, host mismatches, and corrupt metadata", () => {
        state.api!.rememberGroup("source", "root", reference);
        const before = state.values.get(GROUPS_KEY);
        expect(() => state.api!.forgetGroup("source", "other-root", reference)).toThrow("changed");
        state.api!.forgetGroup("copy", "root", reference);
        state.api!.forgetGroup("source", "root", { ...reference, workfrontHost: "other.workfront.com" });
        expect(state.values.get(GROUPS_KEY)).toBe(before);
        state.values.set(GROUPS_KEY, "broken");
        expect(() => state.api!.forgetGroup("source", "root", reference)).toThrow();
        expect(state.values.get(GROUPS_KEY)).toBe("broken");
    });
    it("binds references to the source file and does not adopt links from a copied document", () => {
        state.api!.rememberGroup("source", "root", reference);
        expect(parseGroupReferences(state.api!.readGroupReferences().raw, "source")).toEqual([reference]);
        expect(parseGroupReferences(state.api!.readGroupReferences().raw, "copy")).toEqual([]);
        state.api!.rememberGroup("copy", "root", { ...reference, id: "copy-group" });
        expect(parseGroupReferences(state.api!.readGroupReferences().raw, "copy").map(item => item.id)).toEqual(["copy-group"]);
    });
    it("rejects corruption, navigation and quota exhaustion without evicting any existing group", () => {
        state.api!.rememberGroup("source", "root", reference);
        const before = state.values.get(GROUPS_KEY);
        expect(() => state.api!.rememberGroup("source", "another-root", reference)).toThrow("changed");
        state.values.set("other", "x".repeat(2900));
        expect(() => state.api!.rememberGroup("source", "root", { ...reference, id: "another-group" })).toThrow("insufficient");
        expect(state.values.get(GROUPS_KEY)).toBe(before);
        state.values.set(GROUPS_KEY, "broken");
        expect(() => state.api!.rememberGroup("source", "root", reference)).toThrow();
        expect(state.values.get(GROUPS_KEY)).toBe("broken");
    });
});

describe("document submission receipts", () => {
    const tenantConnection = { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" };
    const tenantReceipt: SubmissionReceipt = { ...receipt, tenantConnection };

    it("stores mixed legacy and customer-bound receipts once, with a deduplicated connection table", () => {
        const context = { expressDocumentId: "file", rootId: "root" };
        state.api!.recordReceipt(context, receipt);
        state.api!.recordReceipt(context, tenantReceipt);
        state.api!.recordReceipt(context, { ...tenantReceipt, submissionId: "another" });
        const raw = state.values.get(RECEIPT_KEY)!;
        const wire = JSON.parse(raw);
        expect(wire.version).toBe(2);
        expect(wire.connections).toEqual([tenantConnection]);
        expect(wire.receipts.map((item: { connection?: number }) => item.connection)).toEqual([0, 0, undefined]);
        expect(raw).not.toContain("tenantConnection");
        const collection = parseReceipts(raw)!;
        expect(collection.receipts).toHaveLength(3);
        expect(collection.receipts[0]?.tenantConnection).toEqual(tenantConnection);
        expect(collection.receipts[2]?.tenantConnection).toBeUndefined();
        expect(receiptMatchesConnection(tenantReceipt, { workfrontHost: receipt.workfrontHost, tenantConnection })).toBe(true);
        expect(receiptMatchesConnection(receipt, { workfrontHost: receipt.workfrontHost, tenantConnection })).toBe(false);
        expect(receiptMatchesConnection(tenantReceipt, { workfrontHost: receipt.workfrontHost })).toBe(false);
    });

    it("keeps other customer bindings and replacement versions when explicitly removing an exact shared link", () => {
        const context = { expressDocumentId: "file", rootId: "root" };
        const other = { ...tenantReceipt, tenantConnection: { ...tenantConnection, connectionId: "connection-other-aaaaaaaa" } };
        state.api!.recordReceipt(context, tenantReceipt);
        state.api!.recordReceipt(context, other);
        state.api!.removeReceipts(context, [receipt]);
        expect(parseReceipts(state.values.get(RECEIPT_KEY))!.receipts).toHaveLength(2);
        const kept = state.api!.removeReceipts(context, [tenantReceipt])!;
        expect(kept.receipts).toEqual([other]);
        state.api!.recordReceipt(context, { ...tenantReceipt, documentVersionId: "replacement" });
        expect(state.api!.removeReceipts(context, [tenantReceipt])!.receipts).toHaveLength(2);
        expect(receiptMatchesConnection(other, { workfrontHost: receipt.workfrontHost, tenantConnection })).toBe(false);
    });

    it("measures compact v2 UTF-8 bytes at the exact limit and preserves unrelated metadata under real quota pressure", () => {
        const first = mergeReceipt(undefined, "file", { ...tenantReceipt, fileName: "\u2728".repeat(40) }, 3072);
        const size = utf8Size(serializeReceipts(first));
        expect(mergeReceipt(undefined, "file", first.receipts[0]!, size)).toEqual(first);
        expect(() => mergeReceipt(undefined, "file", first.receipts[0]!, size - 1)).toThrow("insufficient");
        state.values.set("other", "x".repeat(900));
        for (let index = 0; index < 12; index++) state.api!.recordReceipt({ expressDocumentId: "file", rootId: "root" }, {
            ...tenantReceipt, submissionId: String(index), fileName: "\u2728".repeat(120)
        });
        expect([...state.values].reduce((sum, [key, value]) => sum + utf8Size(key) + utf8Size(value), 0)).toBeLessThanOrEqual(3072);
        expect(parseReceipts(state.values.get(RECEIPT_KEY))!.omitted).toBeGreaterThan(0);
        expect(state.values.get("other")).toHaveLength(900);
    });

    it("rejects unknown versions and malformed v2 associations without overwriting existing metadata", () => {
        const collection = mergeReceipt(undefined, "file", tenantReceipt, 3072);
        const wire = JSON.parse(serializeReceipts(collection));
        for (const invalid of [
            { ...wire, version: 3 }, { ...wire, connections: [] },
            { ...wire, connections: [{ ...tenantConnection, secret: "not-allowed" }] },
            { ...wire, receipts: [{ ...wire.receipts[0], connection: -1 }] },
            { ...wire, receipts: [{ ...wire.receipts[0], tenantConnection }] }
        ]) {
            const raw = JSON.stringify(invalid);
            state.values.set(RECEIPT_KEY, raw);
            expect(() => state.api!.recordReceipt({ expressDocumentId: "file", rootId: "root" }, tenantReceipt)).toThrow();
            expect(() => state.api!.removeReceipts({ expressDocumentId: "file", rootId: "root" }, [tenantReceipt])).toThrow();
            expect(state.values.get(RECEIPT_KEY)).toBe(raw);
        }
    });

    it("retains v2 links on copied files, navigation and read-only documents", () => {
        const context = { expressDocumentId: "file", rootId: "root" };
        state.api!.recordReceipt(context, tenantReceipt);
        const before = state.values.get(RECEIPT_KEY);
        expect(() => state.api!.removeReceipts({ ...context, expressDocumentId: "copy" }, [tenantReceipt])).toThrow("different");
        expect(() => state.api!.removeReceipts({ ...context, rootId: "other-root" }, [tenantReceipt])).toThrow("changed");
        const readOnly = vi.spyOn(state.values, "delete").mockImplementation(() => { throw new Error("Read-only document"); });
        expect(() => state.api!.removeReceipts(context, [tenantReceipt])).toThrow("Read-only");
        expect(state.values.get(RECEIPT_KEY)).toBe(before);
        readOnly.mockRestore();
    });

    it("preserves receipts from other submissions and updates the same submission idempotently", () => {
        const api = state.api!;
        const context = { expressDocumentId: "express-file", rootId: "root" };
        api.recordReceipt(context, receipt);
        api.recordReceipt(context, { ...receipt, submissionId: "second", documentId: "second-document" });
        const updated = api.recordReceipt(context, { ...receipt, fileName: "Updated name.mp4" });
        expect(updated.receipts.map(item => item.submissionId)).toEqual(["submission", "second"]);
        expect(updated.receipts[0]?.fileName).toBe("Updated name.mp4");
        expect(parseReceipts(api.readReceipts().raw)).toEqual(updated);
    });

    it("does not attribute a copied document's old submissions to the new file", () => {
        const old = mergeReceipt(undefined, "original-file", receipt, 3072);
        const next = mergeReceipt(JSON.stringify(old), "copied-file", { ...receipt, submissionId: "new" }, 3072);
        expect(next.expressDocumentId).toBe("copied-file");
        expect(next.receipts.map(item => item.submissionId)).toEqual(["new"]);
    });

    it("fits the real UTF-8 quota including other metadata and reports omitted older receipts", () => {
        state.values.set("other", "x".repeat(900));
        for (let index = 0; index < 12; index++) {
            state.api!.recordReceipt({ expressDocumentId: "file", rootId: "root" }, {
                ...receipt, submissionId: String(index), fileName: "\u2728".repeat(120)
            });
        }
        const size = [...state.values].reduce((sum, [key, value]) => sum + utf8Size(key) + utf8Size(value), 0);
        expect(size).toBeLessThanOrEqual(3072);
        const saved = parseReceipts(state.values.get(RECEIPT_KEY))!;
        expect(saved.receipts[0]?.submissionId).toBe("11");
        expect(saved.omitted).toBeGreaterThan(0);
        expect(saved.receipts.length + saved.omitted).toBe(12);
        expect(state.values.get("other")).toHaveLength(900);
    });

    it("preserves existing metadata on malformed data, quota exhaustion, or document navigation", () => {
        state.values.set(RECEIPT_KEY, "broken");
        expect(() => state.api!.recordReceipt({ expressDocumentId: "file", rootId: "root" }, receipt)).toThrow("malformed");
        expect(state.values.get(RECEIPT_KEY)).toBe("broken");
        state.values.clear();
        state.values.set("other", "x".repeat(3000));
        expect(() => state.api!.recordReceipt({ expressDocumentId: "file", rootId: "root" }, receipt)).toThrow("insufficient");
        expect(state.values.has(RECEIPT_KEY)).toBe(false);
        expect(() => state.api!.recordReceipt({ expressDocumentId: "file", rootId: "different-root" }, receipt)).toThrow("changed");
    });

    it("rejects foreign URL hosts and unsupported receipt fields instead of storing them", () => {
        expect(() => mergeReceipt(undefined, "file", { ...receipt, workfrontHost: "evil.example" }, 3072)).toThrow("invalid");
        const data = mergeReceipt(undefined, "file", receipt, 3072);
        expect(() => parseReceipts(JSON.stringify({ ...data, credentials: "not-allowed" }))).toThrow("unsupported");
    });

    it("removes only matching saved relationships and preserves receipts added since the original read", () => {
        const api = state.api!;
        const context = { expressDocumentId: "file", rootId: "root" };
        api.recordReceipt(context, receipt);
        const second = { ...receipt, submissionId: "second", documentVersionId: "second-version" };
        api.recordReceipt(context, second);
        expect(api.removeReceipts(context, [receipt])?.receipts).toEqual([second]);
        api.recordReceipt(context, { ...receipt, documentVersionId: "replacement-version" });
        const kept = api.removeReceipts(context, [receipt])!;
        expect(kept.receipts.map(item => item.documentVersionId)).toEqual(["replacement-version", "second-version"]);
    });

    it("removes the metadata key when the last receipt is removed without touching other add-on data", () => {
        const context = { expressDocumentId: "file", rootId: "root" };
        state.values.set("other", "keep");
        state.api!.recordReceipt(context, receipt);
        expect(state.api!.removeReceipts(context, [receipt])).toBeUndefined();
        expect(state.values.has(RECEIPT_KEY)).toBe(false);
        expect(state.values.get("other")).toBe("keep");
    });

    it("refuses removal after navigation, copied-document binding changes, or malformed metadata", () => {
        const context = { expressDocumentId: "file", rootId: "root" };
        state.api!.recordReceipt(context, receipt);
        const before = state.values.get(RECEIPT_KEY);
        expect(() => state.api!.removeReceipts({ ...context, rootId: "other-root" }, [receipt])).toThrow("changed");
        expect(() => state.api!.removeReceipts({ ...context, expressDocumentId: "copy" }, [receipt])).toThrow("different");
        expect(state.values.get(RECEIPT_KEY)).toBe(before);
        state.values.set(RECEIPT_KEY, "broken");
        expect(() => state.api!.removeReceipts(context, [receipt])).toThrow("malformed");
        expect(state.values.get(RECEIPT_KEY)).toBe("broken");
    });

    it("surfaces Express metadata permission failures and keeps the existing receipt", () => {
        const context = { expressDocumentId: "file", rootId: "root" };
        state.api!.recordReceipt(context, receipt);
        const before = state.values.get(RECEIPT_KEY);
        const readOnly = vi.spyOn(state.values, "delete").mockImplementation(() => { throw new Error("Read-only document"); });
        expect(() => state.api!.removeReceipts(context, [receipt])).toThrow("Read-only");
        expect(state.values.get(RECEIPT_KEY)).toBe(before);
        readOnly.mockRestore();
    });
});
