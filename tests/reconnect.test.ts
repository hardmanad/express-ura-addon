import { describe, expect, it, vi } from "vitest";
import type { ConnectionSettings } from "../src/config";
import type { SubmissionReceipt } from "../src/contracts/receipts";
import type { GroupReference, SubmissionGroup, VersionContext } from "../src/contracts/versioning";
import { IntegrationError } from "../src/services/http";
import { reconnectBundle, recoveryBundles } from "../src/workflows/reconnect";

const settings: ConnectionSettings = {
    workfrontHost: "example.my.workfront.adobe.com", proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
    workfrontToken: "synthetic-token", workfrontTokenType: "Bearer",
    tenantConnection: { tenantId: "current-tenant-aaaaaaaa", connectionId: "current-connection-aaaaaaaa" }
};
const previous = { tenantId: "previous-tenant-aaaaaaaa", connectionId: "previous-connection-aaaaaaaa" };
const receipts: SubmissionReceipt[] = ["a", "b"].map((id, index) => ({
    submissionId: `00000000-0000-4000-8000-00000000000${index}`, documentId: id.repeat(32),
    documentVersionId: String(index + 1).repeat(32), workfrontHost: settings.workfrontHost,
    fileName: `Page ${index + 1}.jpg`, submittedAt: "2026-12-18T12:00:00Z", format: "jpg", scope: "entireDocument",
    tenantConnection: previous
}));
const reference: GroupReference = {
    id: "00000000-0000-4000-8000-000000000010", workfrontHost: settings.workfrontHost, tenantConnection: previous,
    recovery: { format: "jpg", scope: "entireDocument", pageCount: 2,
        files: receipts.map((receipt, index) => [receipt.documentId, receipt.documentVersionId, receipt.submissionId, `page-${index}`]),
        excluded: [] }
};
function harness() {
    const bundle = recoveryBundles(settings, [reference], receipts)[0]!;
    const reviewed: Record<string, VersionContext> = Object.fromEntries(receipts.map(receipt => [receipt.documentId, {
        documentId: receipt.documentId, documentVersionId: "f".repeat(32), name: receipt.fileName, version: "2",
        projectId: "c".repeat(32), approvalExists: false, pending: false, canRecall: false, canAddVersion: true
    }]));
    const versions = {
        reconnectAssociation: vi.fn(async (_reference: GroupReference, receipt: SubmissionReceipt) => ({
            context: reviewed[receipt.documentId]!,
            submissionId: `00000000-0000-4000-8000-00000000002${receipts.indexOf(receipt)}`,
            groupId: "00000000-0000-4000-8000-000000000030"
        })),
        saveGroup: vi.fn(async (group: SubmissionGroup) => ({ ...group, revision: group.revision + 1 })),
        getGroup: vi.fn<() => Promise<SubmissionGroup>>()
    };
    const groups = { references: vi.fn().mockResolvedValue([reference]), reconnect: vi.fn().mockResolvedValue(undefined) };
    const history = { context: { rootId: "root", expressDocumentId: "source" },
        copied: false, collection: { version: 2 as const, expressDocumentId: "source", omitted: 0, receipts } };
    const receiptStore = { load: vi.fn().mockResolvedValue(history) };
    const ensureCurrent = vi.fn().mockResolvedValue(undefined);
    const options = { bundle, settings, reviewed, versions, groups, receipts: receiptStore, ensureCurrent,
        isCurrent: () => true, concurrency: 2, mappings: Object.fromEntries(receipts.map((receipt, index) =>
            [receipt.documentId, `page-${index}`])) };
    return { ...options, options, history };
}

describe("whole-bundle reconnection", () => {
    it("blocks missing snapshots, missing members, duplicate targets and other instances instead of inferring a partial bundle", () => {
        const { recovery: ignored, ...oldReference } = reference;
        const incomplete = recoveryBundles(settings, [reference], receipts.slice(0, 1))[0]!;
        expect(incomplete.blockedReason).toContain("Every original member");
        expect(recoveryBundles(settings, [oldReference], receipts)[0]?.blockedReason).toContain("complete original bundle");
        expect(recoveryBundles(settings, [{ ...oldReference, recoveryUnavailable: "link_forgotten" }],
            receipts.slice(1))[0]?.blockedReason).toContain("can no longer be reconnected");
        expect(recoveryBundles(settings, [{ ...reference, recoveryPending: true }], receipts)[0]?.blockedReason).toContain("unfinished update");
        expect(recoveryBundles(settings, [{ ...reference, workfrontHost: "other.my.workfront.com" }], receipts)[0]?.blockedReason)
            .toContain("another Workfront instance");
        const duplicate = { ...reference, recovery: { ...reference.recovery!,
            files: [reference.recovery!.files[0]!, reference.recovery!.files[0]!] } };
        expect(recoveryBundles(settings, [duplicate], receipts)[0]?.blockedReason).toContain("layout");
        expect(recoveryBundles(settings, [{ ...reference, tenantConnection: settings.tenantConnection }], receipts)).toEqual([]);
    });

    it("waits for the entire bundle before saving one group and replacing all local associations together", async () => {
        const h = harness();
        let finish!: (value: Awaited<ReturnType<typeof h.versions.reconnectAssociation>>) => void;
        const first = await h.versions.reconnectAssociation(reference, receipts[0]!);
        h.versions.reconnectAssociation.mockClear();
        h.versions.reconnectAssociation.mockReturnValueOnce(new Promise(resolve => { finish = resolve; }));
        const result = reconnectBundle(h.options);
        await vi.waitFor(() => expect(h.versions.reconnectAssociation).toHaveBeenCalledTimes(2));
        expect(h.versions.saveGroup).not.toHaveBeenCalled();
        expect(h.groups.reconnect).not.toHaveBeenCalled();
        finish(first);
        const group = await result;
        expect(group.files.map(file => file.pageId)).toEqual(["page-0", "page-1"]);
        expect(group.files.every(file => file.documentVersionId === "f".repeat(32))).toBe(true);
        expect(h.groups.reconnect).toHaveBeenCalledOnce();
        const [, oldReference, newReference, changes] = h.groups.reconnect.mock.calls[0]!;
        expect(oldReference).toEqual(reference);
        expect(newReference.tenantConnection).toEqual(settings.tenantConnection);
        expect(newReference.recovery.files).toHaveLength(2);
        expect(changes).toHaveLength(2);
        expect(changes.every((change: { replacement: SubmissionReceipt }) =>
            change.replacement.tenantConnection === settings.tenantConnection)).toBe(true);
    });

    it("does not commit any Express association when one document fails confirmation", async () => {
        const h = harness();
        h.versions.reconnectAssociation.mockRejectedValueOnce(new Error("Document access changed"));
        await expect(reconnectBundle(h.options)).rejects.toThrow("Document access changed");
        expect(h.versions.saveGroup).not.toHaveBeenCalled();
        expect(h.groups.reconnect).not.toHaveBeenCalled();
        expect(h.versions.reconnectAssociation).toHaveBeenCalledTimes(2);
    });

    it("reuses the confirmed backend group after a local metadata failure instead of creating duplicates", async () => {
        const h = harness();
        h.groups.reconnect.mockRejectedValueOnce(new Error("Metadata is read-only"));
        await expect(reconnectBundle(h.options)).rejects.toThrow("Metadata is read-only");
        const group = { ...h.versions.saveGroup.mock.calls[0]![0], revision: 1 };
        h.versions.getGroup.mockResolvedValue(group);
        h.versions.saveGroup.mockRejectedValueOnce(new IntegrationError("Already saved", "VERSION_CONFLICT"));
        await expect(reconnectBundle(h.options)).resolves.toEqual(group);
        expect(h.versions.getGroup).toHaveBeenCalledWith(group.id);
        expect(h.groups.reconnect).toHaveBeenCalledTimes(2);
        expect(h.versions.saveGroup.mock.calls[0]![0].id).toBe(h.versions.saveGroup.mock.calls[1]![0].id);
    });

    it("rejects copied files, missing mappings, changed local bundles and documents moved to another project", async () => {
        for (const change of [
            (h: ReturnType<typeof harness>) => { h.history.copied = true; },
            (h: ReturnType<typeof harness>) => { h.options.mappings = {}; },
            (h: ReturnType<typeof harness>) => { h.groups.references.mockResolvedValue([]); },
            (h: ReturnType<typeof harness>) => { h.reviewed[receipts[1]!.documentId]!.projectId = "other"; }
        ]) {
            const h = harness(); change(h);
            await expect(reconnectBundle(h.options)).rejects.toThrow();
            expect(h.versions.reconnectAssociation).not.toHaveBeenCalled();
            expect(h.groups.reconnect).not.toHaveBeenCalled();
        }
    });

    it("does not publish recovered metadata after document navigation", async () => {
        const h = harness();
        let current = true;
        h.options.isCurrent = () => current;
        h.ensureCurrent.mockImplementation(async () => { if (!current) throw new Error("Document changed"); });
        h.versions.reconnectAssociation.mockImplementation(async (_reference, receipt) => {
            current = false;
            return { context: h.reviewed[receipt.documentId]!, submissionId: "00000000-0000-4000-8000-000000000020",
                groupId: "00000000-0000-4000-8000-000000000030" };
        });
        await expect(reconnectBundle(h.options)).rejects.toThrow("Document changed");
        expect(h.groups.reconnect).not.toHaveBeenCalled();
    });
});
