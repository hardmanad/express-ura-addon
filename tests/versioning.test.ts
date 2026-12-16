import { describe, expect, it, vi } from "vitest";
import type { SubmissionGroup, VersionContext } from "../src/contracts/versioning";
import type { ApprovalTemplate } from "../src/contracts/approvals";
import { planVersionUpdate, recallGroupApprovals, resumeVersionGroup, submitVersionGroup } from "../src/workflows/versioning";
import { IntegrationError } from "../src/services/http";
import { loadSubmissionHistory } from "../src/workflows/submission-history";
import type { ReceiptCollection, ReceiptContext, ReceiptReference } from "../src/contracts/receipts";

const group: SubmissionGroup = {
    id: "group", sourceDocumentId: "source", projectId: "project", projectName: "Project",
    format: "png", scope: "entireDocument", pageCount: 2, revision: 1,
    files: ["a", "b"].map(id => ({
        artifactId: `artifact-${id}`, pageId: id, documentId: `document-${id}`, documentVersionId: `version-${id}`,
        fileName: `Campaign-${id}.png`, templateId: "template", submissionId: `old-${id}`
    }))
};
const template: ApprovalTemplate = {
    templateId: "template", name: "Review", stages: [{
        stageId: "stage", name: "Stage",
        participants: [{ participantId: "user", participantType: "USER", participantRole: "approver" }]
    }]
};
function harness() {
    const plan = planVersionUpdate(group, ["b", "c"]);
    const versions = {
        context: vi.fn(async (documentId: string) => ({
            documentId, documentVersionId: `version-${documentId.at(-1)}`, projectId: "project", name: "Campaign.png", version: "1",
            approvalExists: false, pending: false, canRecall: false, canAddVersion: true
        })),
        saveGroup: vi.fn(async (value: SubmissionGroup) => ({ ...structuredClone(value), revision: value.revision + 1 }))
    };
    const workfront = { uploadDocument: vi.fn(async (_project: string, _file: Blob, name: string, options?: {
        target?: { documentId: string }; submissionId?: string;
    }) => ({ ID: options?.target?.documentId ?? "new-document", currentVersionID: `new-${options?.submissionId}`, name })) };
    const approvals = {
        getApproval: vi.fn(),
        createApproval: vi.fn(async (request: { submissionId: string; documentVersionId: string; templateId: string }) => ({
            ...request, approvalGuid: "approval", status: "in review", isEsmAsset: true, frameSyncStatus: false
        }))
    };
    const options = {
        group: structuredClone(group), plan, files: ["b", "c"].map(pageId => ({
            pageId, name: `Campaign-${pageId}.png`, blob: new Blob([pageId], { type: "image/png" })
        })),
        templates: Object.fromEntries(plan.included.map(item => [item.artifactId, template])),
        versions, workfront, approvals, groups: { remember: vi.fn().mockResolvedValue(undefined) },
        workfrontHost: "example.my.workfront.adobe.com", onUpdate: vi.fn(), onDocumentAttached: vi.fn().mockResolvedValue(undefined)
    };
    return { options, versions, workfront, approvals };
}

function recallHarness() {
    const target: SubmissionGroup = { ...group, pageCount: 3, files: [...group.files, {
        ...group.files[0]!, artifactId: "artifact-c", pageId: "c", documentId: "document-c", documentVersionId: "version-c"
    }] };
    const state = new Map<string, VersionContext>(target.files.map(file => [file.documentId, {
        documentId: file.documentId, documentVersionId: file.documentVersionId, projectId: "project",
        name: file.fileName, version: "1", approvalExists: true, approvalGuid: `approval-${file.documentId}`,
        pending: true, canRecall: true, canAddVersion: false
    }]));
    const success = async (context: VersionContext, _operationId: string) => {
        const { approvalGuid, ...rest } = context;
        state.set(context.documentId, { ...rest, approvalExists: false, pending: false, canRecall: false, canAddVersion: true });
        return { recalled: true as const, documentId: context.documentId, documentVersionId: context.documentVersionId };
    };
    const options = {
        group: target, expected: structuredClone([...state.values()]),
        versions: {
            getGroup: vi.fn(async () => structuredClone(target)),
            context: vi.fn(async (documentId: string) => {
                const context = state.get(documentId);
                if (!context) throw new Error("Missing file");
                return structuredClone(context);
            }),
            recall: vi.fn(success)
        },
        ensureCurrent: vi.fn(async () => {})
    };
    return { options, state, success };
}

describe("guarded group recall", () => {
    it("preflights every file before any recall and confirms the complete group afterward", async () => {
        const { options } = recallHarness();
        const result = await recallGroupApprovals(options);
        expect(result.failure).toBeUndefined();
        expect(Object.values(result.contexts).every(context => !context.pending && context.canAddVersion)).toBe(true);
        expect(options.versions.recall).toHaveBeenCalledTimes(3);
        const firstWrite = options.versions.recall.mock.invocationCallOrder[0]!;
        expect(options.versions.context.mock.invocationCallOrder.slice(0, 3).every(order => order < firstWrite)).toBe(true);
        expect(new Set(options.versions.recall.mock.calls.map(([, operationId]) => operationId)).size).toBe(3);
    });

    it("does not recall any file when one pending approval belongs to another requester", async () => {
        const { options, state } = recallHarness();
        state.set("document-c", { ...state.get("document-c")!, canRecall: false });
        const result = await recallGroupApprovals(options);
        expect(result.failure).toContain("current requester of every pending approval");
        expect(options.versions.recall).not.toHaveBeenCalled();
    });

    it.each(["version", "approval"] as const)("rejects a changed %s before recalling the group", async kind => {
        const { options, state } = recallHarness();
        state.set("document-b", { ...state.get("document-b")!,
            ...(kind === "version" ? { documentVersionId: "new-version" } : { approvalGuid: "new-approval" })
        });
        expect((await recallGroupApprovals(options)).failure).toContain("version or approval changed");
        expect(options.versions.recall).not.toHaveBeenCalled();
    });

    it("stops on partial failure, returns refreshed individual states, and retries only the still-pending approvals", async () => {
        const { options, success } = recallHarness();
        options.versions.recall.mockImplementationOnce(success).mockRejectedValueOnce(new Error("Recall failed"));
        const partial = await recallGroupApprovals(options);
        expect(partial.failure).toContain("Recall failed");
        expect(options.versions.recall.mock.calls.map(([context]) => context.documentId)).toEqual(["document-a", "document-b"]);
        expect(partial.contexts["document-a"]?.pending).toBe(false);
        expect(partial.contexts["document-b"]?.pending).toBe(true);
        expect(partial.contexts["document-c"]?.pending).toBe(true);
        options.versions.recall.mockClear();
        const complete = await recallGroupApprovals({ ...options, expected: Object.values(partial.contexts) });
        expect(complete.failure).toBeUndefined();
        expect(options.versions.recall.mock.calls.map(([context]) => context.documentId)).toEqual(["document-b", "document-c"]);
    });

    it("keeps the group blocked when a final status cannot be confirmed", async () => {
        const { options } = recallHarness();
        const context = options.versions.context.getMockImplementation()!;
        let reads = 0;
        options.versions.context.mockImplementation(async documentId => {
            if (++reads > 3 && documentId === "document-c") throw new Error("Status unavailable");
            return context(documentId);
        });
        const result = await recallGroupApprovals(options);
        expect(result.failure).toContain("statuses could not be confirmed");
        expect(result.errors["document-c"]).toBe("Status unavailable");
        expect(result.contexts["document-c"]).toBeUndefined();
    });

    it("does not mutate when the group changes after preflight", async () => {
        const { options } = recallHarness();
        options.versions.getGroup.mockResolvedValueOnce(options.group)
            .mockResolvedValue({ ...options.group, revision: options.group.revision + 1 });
        expect((await recallGroupApprovals(options)).failure).toContain("submission changed");
        expect(options.versions.recall).not.toHaveBeenCalled();
    });

    it("stops further recalls if the Express document changes during the operation", async () => {
        const { options } = recallHarness();
        options.ensureCurrent.mockImplementation(async () => {
            if (options.versions.recall.mock.calls.length) throw new Error("Express document changed");
        });
        expect((await recallGroupApprovals(options)).failure).toContain("Express document changed");
        expect(options.versions.recall).toHaveBeenCalledTimes(1);
    });
});

function historyHarness() {
    let stored = structuredClone(group);
    let references = [{ id: group.id, workfrontHost: "example.my.workfront.adobe.com" }];
    let collection: ReceiptCollection | undefined = {
        version: 1, expressDocumentId: group.sourceDocumentId, omitted: 0,
        receipts: group.files.map(file => ({
            submissionId: file.submissionId, documentId: file.documentId,
            documentVersionId: file.documentVersionId, workfrontHost: "example.my.workfront.adobe.com",
            fileName: file.fileName, submittedAt: "2026-12-15T12:00:00Z", format: "png", scope: "entireDocument"
        }))
    };
    const options = {
        settings: { workfrontHost: "example.my.workfront.adobe.com", workfrontTokenType: "Bearer" as const },
        receipts: {
            load: vi.fn(async () => ({
                context: { expressDocumentId: "source", rootId: "root" }, copied: false, collection
            })),
            remove: vi.fn(async (_context: ReceiptContext, targets: ReceiptReference[]) => {
                if (!collection) return;
                const receipts = collection.receipts.filter(file => !targets.some(target => target.submissionId === file.submissionId));
                collection = receipts.length ? { ...collection, receipts } : undefined;
                return collection;
            })
        },
        groups: {
            references: vi.fn(async () => references),
            forget: vi.fn(async () => { references = []; })
        },
        versions: {
            getGroup: vi.fn(async () => structuredClone(stored)),
            saveGroup: vi.fn(async (value: SubmissionGroup) => {
                stored = { ...structuredClone(value), revision: value.revision + 1 };
                return stored;
            })
        },
        workfront: {
            getDeletionStatus: vi.fn(async (_files: { documentId: string; documentVersionId: string }[]) => ({
                enabled: true, deleted: [] as { documentId: string; documentVersionId: string; reason: "document" | "version" }[]
            }))
        },
        ensureCurrent: vi.fn(async (_sourceDocumentId: string) => {})
    };
    return options;
}

describe("confirmed-deletion history reconciliation", () => {
    it("removes receipts and the last group reference, retaining the archived backend group and completing idempotently", async () => {
        const options = historyHarness();
        const attempt = { id: "finished-attempt", state: "completed" as const, items: [{
            artifactId: "artifact-a", submissionId: "old-a", templateId: "template",
            fileName: "Campaign-a.png", state: "submitted" as const,
            documentId: "document-a", documentVersionId: "version-a"
        }] };
        options.versions.getGroup.mockResolvedValueOnce({ ...group, attempt });
        options.workfront.getDeletionStatus.mockImplementation(async files => ({
            enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
        }));
        const result = await loadSubmissionHistory(options);
        expect(result).toMatchObject({ groups: [], failures: [], changed: true });
        expect(result.history.collection).toBeUndefined();
        expect(options.versions.saveGroup).toHaveBeenCalledWith(expect.objectContaining({ files: group.files, revision: 1, attempt }));
        expect(options.groups.forget).toHaveBeenCalledWith(expect.objectContaining({ files: group.files, revision: 2 }), options.settings.workfrontHost);
        expect(await loadSubmissionHistory(options)).toMatchObject({ groups: [], failures: [], changed: false });
        expect(options.groups.forget).toHaveBeenCalledTimes(1);
    });

    it("cleans legacy SessionID receipts without loading or altering version groups", async () => {
        const options = historyHarness();
        options.workfront.getDeletionStatus.mockImplementation(async files => ({
            enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
        }));
        const result = await loadSubmissionHistory({
            ...options, settings: { ...options.settings, workfrontTokenType: "sessionID" }
        });
        expect(result).toMatchObject({ groups: [], failures: [], changed: true });
        expect(result.history.collection).toBeUndefined();
        expect(options.groups.references).not.toHaveBeenCalled();
        expect(options.versions.getGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("does not detach a current version group when only an older receipt version was deleted", async () => {
        const options = historyHarness();
        const history = await options.receipts.load();
        options.receipts.load.mockResolvedValue({
            ...history, collection: { ...history.collection!, receipts: [
                { ...history.collection!.receipts[0]!, documentVersionId: "older-version" }
            ] }
        });
        options.workfront.getDeletionStatus.mockResolvedValue({
            enabled: true, deleted: [{ documentId: "document-a", documentVersionId: "older-version", reason: "version" }]
        });
        expect((await loadSubmissionHistory(options)).groups).toEqual([group]);
        expect(options.receipts.remove).toHaveBeenCalledTimes(1);
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("keeps surviving pages and removes deleted excluded pages so a later export cannot resurrect their links", async () => {
        const options = historyHarness();
        const excluded = { ...group.files[0]!, artifactId: "artifact-c", pageId: "c", documentId: "document-c" };
        options.versions.getGroup.mockResolvedValue({ ...group, excluded: [excluded] });
        options.workfront.getDeletionStatus.mockResolvedValue({
            enabled: true, deleted: [group.files[0]!, excluded].map(file => ({ ...file, reason: "document" }))
        });
        const result = await loadSubmissionHistory(options);
        expect(result.groups[0]?.files.map(file => file.documentId)).toEqual(["document-b"]);
        expect(result.groups[0]?.excluded).toEqual([]);
        expect(result.history.collection?.receipts.map(file => file.documentId)).toEqual(["document-b"]);
        expect(planVersionUpdate(result.groups[0]!, ["a", "b", "c"]).included.map(item => item.previous?.documentId))
            .toEqual([undefined, "document-b", undefined]);
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("keeps all links without deletion proof or when tracking is disabled", async () => {
        const options = historyHarness();
        expect(await loadSubmissionHistory(options)).toMatchObject({ groups: [group], changed: false });
        options.workfront.getDeletionStatus.mockResolvedValue({ enabled: false, deleted: [] });
        expect(await loadSubmissionHistory(options)).toMatchObject({ groups: [group], changed: false });
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it.each(["HTTP_404", "HTTP_403", "NETWORK_ERROR"])("keeps links and surfaces %s rather than treating it as proof", async code => {
        const options = historyHarness();
        options.workfront.getDeletionStatus.mockRejectedValue(new IntegrationError("Lookup failed", code));
        const result = await loadSubmissionHistory(options);
        expect(result.groups).toEqual([group]);
        expect(result.failures.join(" ")).toContain("Saved links were kept");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("checks groups without receipts in batches of at most twenty and uses version proof only for the exact version", async () => {
        const options = historyHarness();
        const files = Array.from({ length: 21 }, (_, index) => ({
            ...group.files[0]!, artifactId: `artifact-${index}`, pageId: `page-${index}`,
            documentId: `document-${index}`, documentVersionId: `version-${index}`
        }));
        options.receipts.load.mockResolvedValue({
            context: { expressDocumentId: "source", rootId: "root" }, copied: false, collection: undefined
        });
        options.versions.getGroup.mockResolvedValue({ ...group, files });
        options.workfront.getDeletionStatus.mockImplementation(async batch => ({
            enabled: true, deleted: batch.filter(file => file.documentVersionId === "version-20").map(file => ({ ...file, reason: "version" }))
        }));
        const result = await loadSubmissionHistory(options);
        expect(options.workfront.getDeletionStatus.mock.calls.map(([batch]) => batch.length)).toEqual([20, 1]);
        expect(result.groups[0]?.files).toEqual(files.slice(0, 20));
        expect(options.receipts.remove).not.toHaveBeenCalled();
    });

    it.each(["running", "partial"] as const)("preserves %s recovery and uncertain approval records even after confirmed deletion", async state => {
        const options = historyHarness();
        const pending = { ...group, attempt: { id: "attempt", state, items: [{
            artifactId: "artifact-a", submissionId: "pending-submission", templateId: "template",
            fileName: "Campaign.png", state: "unknown" as const, approvalUncertain: true
        }] } };
        options.versions.getGroup.mockResolvedValue(pending);
        options.workfront.getDeletionStatus.mockImplementation(async files => ({
            enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
        }));
        const result = await loadSubmissionHistory(options);
        expect(result.groups).toEqual([pending]);
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("preserves group references on a revision conflict and never detaches a concurrent update", async () => {
        const options = historyHarness();
        options.workfront.getDeletionStatus.mockImplementation(async files => ({
            enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
        }));
        options.versions.saveGroup.mockRejectedValue(new IntegrationError("Concurrent update", "VERSION_CONFLICT"));
        const result = await loadSubmissionHistory(options);
        expect(result.groups).toEqual([group]);
        expect(result.failures.join(" ")).toContain("Concurrent update");
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("keeps the complete group archive and surfaces a failed Express reference removal", async () => {
        const options = historyHarness();
        options.workfront.getDeletionStatus.mockImplementation(async files => ({
            enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
        }));
        options.groups.forget.mockRejectedValue(new Error("Read-only Express document"));
        const result = await loadSubmissionHistory(options);
        expect(result.groups[0]?.files).toEqual(group.files);
        expect(result.groups[0]?.revision).toBe(2);
        expect(result.failures.join(" ")).toContain("Read-only Express document");
        expect(await options.groups.references()).toHaveLength(1);
    });

    it("does not mutate either tracking system after the Express document changes during the lookup", async () => {
        const options = historyHarness();
        options.workfront.getDeletionStatus.mockImplementation(async files => ({
            enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
        }));
        options.ensureCurrent.mockRejectedValue(new Error("Document changed")).mockResolvedValueOnce(undefined);
        const result = await loadSubmissionHistory(options);
        expect(result.failures.join(" ")).toContain("Document changed");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });
});
describe("submission versioning", () => {
    it("matches source page identities through reordering and distinguishes added and excluded pages", () => {
        const reordered = planVersionUpdate(group, ["b", "a"]);
        expect(reordered.included.map(item => item.previous?.documentId)).toEqual(["document-b", "document-a"]);
        const changed = planVersionUpdate(group, ["b", "c"]);
        expect(changed.included[0]?.previous?.documentId).toBe("document-b");
        expect(changed.included[1]?.previous).toBeUndefined();
        expect(changed.removed.map(item => item.documentId)).toEqual(["document-a"]);
    });
    it("keeps a current-page relationship bound to its original page, not the editor selection", () => {
        const current = { ...group, scope: "currentPage" as const, files: [group.files[0]!] };
        expect(planVersionUpdate(current, ["b", "a"]).included.map(item => item.pageId)).toEqual(["a"]);
        expect(() => planVersionUpdate(current, ["b"])).toThrow("linked source page was removed");
    });
    it("updates retained documents, adds new documents, and keeps excluded Workfront history", async () => {
        const { options, workfront, approvals, versions } = harness();
        const result = await submitVersionGroup(options);
        expect(result.attempt?.state).toBe("completed");
        expect(result.files.map(file => file.documentId)).toEqual(["document-b", "new-document"]);
        expect(result.excluded?.map(file => file.documentId)).toEqual(["document-a"]);
        expect(workfront.uploadDocument.mock.calls[0]?.[3]?.target).toEqual({ documentId: "document-b", documentVersionId: "version-b" });
        expect(workfront.uploadDocument.mock.calls[1]?.[3]?.target).toBeUndefined();
        expect(approvals.createApproval).toHaveBeenCalledTimes(2);
        expect(approvals.getApproval).not.toHaveBeenCalled();
        expect(versions.saveGroup.mock.calls[0]?.[0].attempt?.items.every(item => item.state === "pending")).toBe(true);
        const firstApproval = approvals.createApproval.mock.invocationCallOrder[0]!;
        expect(workfront.uploadDocument.mock.invocationCallOrder.every(order => order < firstApproval)).toBe(true);
        const allAttached = versions.saveGroup.mock.calls.findIndex(([value]) =>
            value.attempt?.items.every(item => item.state === "attached"));
        expect(allAttached).toBeGreaterThan(0);
        expect(versions.saveGroup.mock.invocationCallOrder[allAttached]).toBeLessThan(firstApproval);
    });
    it("blocks the complete batch before writes when any retained document is pending", async () => {
        const { options, versions, workfront } = harness();
        versions.context.mockResolvedValueOnce({
            documentId: "document-b", documentVersionId: "version-b", name: "Campaign.png", projectId: "project", version: "1",
            approvalExists: true, pending: true, canRecall: false, canAddVersion: false
        });
        await expect(submitVersionGroup(options)).rejects.toThrow("Refresh");
        expect(workfront.uploadDocument).not.toHaveBeenCalled();
        expect(versions.saveGroup).not.toHaveBeenCalled();
    });
    it("also uploads every file before requesting approvals for a brand-new submission group", async () => {
        const { options, workfront, approvals } = harness();
        options.group = { ...options.group, revision: 0, files: [] };
        options.plan = planVersionUpdate(options.group, ["b", "c"]);
        options.templates = Object.fromEntries(options.plan.included.map(entry => [entry.artifactId, template]));
        const result = await submitVersionGroup(options);
        expect(result.attempt?.state).toBe("completed");
        expect(workfront.uploadDocument).toHaveBeenCalledTimes(2);
        expect(workfront.uploadDocument.mock.invocationCallOrder[1]).toBeLessThan(approvals.createApproval.mock.invocationCallOrder[0]!);
    });
    it("checkpoints an attached version before approval and never retries an uncertain write", async () => {
        const { options, workfront, approvals, versions } = harness();
        approvals.createApproval.mockRejectedValueOnce(new IntegrationError("Unknown", "APPROVAL_OUTCOME_UNKNOWN", true));
        const result = await submitVersionGroup(options);
        expect(result.attempt?.state).toBe("partial");
        expect(result.attempt?.items[0]?.state).toBe("attached");
        expect(workfront.uploadDocument).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval).toHaveBeenCalledTimes(1);
        const checkpoint = versions.saveGroup.mock.calls.findIndex(([value]) =>
            value.files.some(file => file.documentId === "document-b" && file.documentVersionId.startsWith("new-")));
        expect(checkpoint).toBeGreaterThan(0);
        expect(versions.saveGroup.mock.invocationCallOrder[checkpoint]).toBeLessThan(approvals.createApproval.mock.invocationCallOrder[0]!);
        expect(result.attempt?.items[0]?.approvalUncertain).toBe(true);
    });
    it("resumes missing uploads before any approvals without repeating confirmed attachments", async () => {
        const { options, versions, workfront, approvals } = harness();
        workfront.uploadDocument.mockImplementationOnce(workfront.uploadDocument.getMockImplementation()!)
            .mockRejectedValueOnce(new IntegrationError("Upload rejected.", "UPLOAD_FAILED"));
        const partial = await submitVersionGroup(options);
        expect(approvals.createApproval).not.toHaveBeenCalled();
        const uploaded = partial.files.find(file => file.artifactId === "artifact-b")!;
        versions.context.mockImplementation(async documentId => ({
            documentId, documentVersionId: uploaded.documentVersionId, projectId: "project", name: uploaded.fileName, version: "2",
            approvalExists: false, pending: false, canRecall: false, canAddVersion: true
        }));
        approvals.getApproval.mockResolvedValue({ approvalExists: false });
        const exportRemaining = vi.fn(async (_entries: { pageId?: string }[]) => [options.files[1]!]);
        const result = await resumeVersionGroup({
            ...options, group: partial, exportRemaining, versions: { ...versions,
                operation: vi.fn(async (operationId: string) => {
                    if (operationId !== uploaded.submissionId) throw new IntegrationError("Not found", "VERSION_OPERATION_NOT_FOUND");
                    return { state: "completed" as const, result: {
                    ID: uploaded.documentId, currentVersionID: uploaded.documentVersionId, name: uploaded.fileName
                    } };
                })
            }
        });
        expect(result.attempt?.state).toBe("completed");
        expect(result.excluded?.map(file => file.documentId)).toEqual(["document-a"]);
        expect(workfront.uploadDocument).toHaveBeenCalledTimes(3);
        expect(workfront.uploadDocument.mock.calls[2]?.[3]?.target).toBeUndefined();
        expect(approvals.createApproval).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval.mock.invocationCallOrder[0]).toBeGreaterThan(workfront.uploadDocument.mock.invocationCallOrder[2]!);
        expect(exportRemaining.mock.calls[0]?.[0]?.map((entry: { pageId?: string }) => entry.pageId)).toEqual(["c"]);
    });
    it("does not mistake an interrupted upload for an unstarted page when its operation is not yet visible", async () => {
        const { options, versions, workfront } = harness();
        const partial: SubmissionGroup = { ...group, attempt: {
            id: "attempt", state: "running", items: [{
                artifactId: "artifact-b", submissionId: "interrupted", templateId: "template",
                fileName: "Campaign-b.png", pageId: "b", state: "uploading"
            }]
        } };
        const exportRemaining = vi.fn();
        await expect(resumeVersionGroup({
            ...options, group: partial, exportRemaining, versions: { ...versions,
                operation: vi.fn().mockRejectedValue(new IntegrationError("Not found", "VERSION_OPERATION_NOT_FOUND"))
            }
        })).rejects.toThrow("Not found");
        expect(exportRemaining).not.toHaveBeenCalled();
        expect(workfront.uploadDocument).not.toHaveBeenCalled();
    });
    it("resumes remaining approvals after confirming an uncertain success without exporting or uploading again", async () => {
        const { options, versions, workfront, approvals } = harness();
        approvals.createApproval.mockRejectedValueOnce(new IntegrationError("Unknown", "APPROVAL_OUTCOME_UNKNOWN", true));
        const partial = await submitVersionGroup(options);
        const first = partial.files.find(file => file.artifactId === "artifact-b")!;
        versions.context.mockImplementation(async documentId => {
            const uploaded = partial.files.find(file => file.documentId === documentId)!;
            return {
                documentId, documentVersionId: uploaded.documentVersionId, projectId: "project", name: uploaded.fileName, version: "2",
                approvalExists: documentId === first.documentId, pending: documentId === first.documentId,
                canRecall: documentId === first.documentId, canAddVersion: documentId !== first.documentId
            };
        });
        approvals.getApproval.mockImplementation(async versionId => ({
            approvalExists: versionId === first.documentVersionId, templateId: "template"
        }));
        const exportRemaining = vi.fn();
        const result = await resumeVersionGroup({
            ...options, group: partial, exportRemaining, versions: { ...versions,
                operation: vi.fn(async (operationId: string) => {
                    const uploaded = partial.files.find(file => file.submissionId === operationId)!;
                    return { state: "completed" as const, result: {
                        ID: uploaded.documentId, currentVersionID: uploaded.documentVersionId, name: uploaded.fileName
                    } };
                })
            }
        });
        expect(result.attempt?.state).toBe("completed");
        expect(exportRemaining).not.toHaveBeenCalled();
        expect(workfront.uploadDocument).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval.mock.calls[0]?.[0].documentVersionId).toBe(first.documentVersionId);
        expect(approvals.createApproval.mock.calls[1]?.[0].documentVersionId).not.toBe(first.documentVersionId);
    });
    it("does not replay an uncertain approval when read-back still cannot confirm it", async () => {
        const { options, versions, workfront, approvals } = harness();
        approvals.createApproval.mockRejectedValueOnce(new IntegrationError("Unknown", "APPROVAL_OUTCOME_UNKNOWN", true));
        const partial = await submitVersionGroup(options);
        versions.context.mockImplementation(async documentId => {
            const uploaded = partial.files.find(file => file.documentId === documentId)!;
            return {
                documentId, documentVersionId: uploaded.documentVersionId, projectId: "project", name: uploaded.fileName, version: "2",
                approvalExists: false, pending: false, canRecall: false, canAddVersion: true
            };
        });
        approvals.getApproval.mockResolvedValue({ approvalExists: false });
        const result = await resumeVersionGroup({
            ...options, group: partial, exportRemaining: vi.fn(), versions: { ...versions,
                operation: vi.fn(async (operationId: string) => {
                    const uploaded = partial.files.find(file => file.submissionId === operationId)!;
                    return { state: "completed" as const, result: {
                        ID: uploaded.documentId, currentVersionID: uploaded.documentVersionId, name: uploaded.fileName
                    } };
                })
            }
        });
        expect(result.attempt?.state).toBe("partial");
        expect(workfront.uploadDocument).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval).toHaveBeenCalledTimes(1);
    });
});
