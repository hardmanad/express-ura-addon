import { describe, expect, it, vi } from "vitest";
import type { SubmissionGroup, VersionContext } from "../src/contracts/versioning";
import type { ApprovalTemplate } from "../src/contracts/approvals";
import { planVersionUpdate, recallGroupApprovals, resumeVersionGroup, submitVersionGroup } from "../src/workflows/versioning";
import { IntegrationError } from "../src/services/http";
import { loadSubmissionHistory } from "../src/workflows/submission-history";
import type { ReceiptCollection, ReceiptContext, ReceiptReference } from "../src/contracts/receipts";
import { clearDeletedDocument, collectDocumentLinks, confirmedDocumentDeletion, readDocumentDeletions,
    type DocumentDeletion } from "../src/workflows/document-links";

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
            context: vi.fn(async (_documentId: string): Promise<VersionContext> => {
                throw new IntegrationError("Not found", "WORKFRONT_NOT_FOUND");
            }),
            getGroup: vi.fn(async () => structuredClone(stored)),
            saveGroup: vi.fn(async (value: SubmissionGroup) => {
                stored = { ...structuredClone(value), revision: value.revision + 1 };
                return stored;
            })
        },
        workfront: {
            getTenantDeletionEvidence: vi.fn(),
            getDeletionStatus: vi.fn(async (_files: { documentId: string; documentVersionId: string }[]) => ({
                enabled: true, deleted: [] as { documentId: string; documentVersionId: string; reason: "document" | "version" }[]
            }))
        },
        ensureCurrent: vi.fn(async (_sourceDocumentId: string) => {})
    };
    return options;
}

describe("confirmed-deletion history reconciliation", () => {
    it.each(["SUBMISSION_GROUP_NOT_FOUND", "TENANT_DOCUMENT_NOT_TRACKED", "WORKFRONT_PERMISSION_DENIED", "HTTP_404"])(
        "retains document metadata without exposing internal group errors for %s", async code => {
        const options = historyHarness();
        options.versions.getGroup.mockRejectedValue(new IntegrationError("This saved submission group could not be found.", code));
        const result = await loadSubmissionHistory(options);
        expect(result).toMatchObject({ groups: [], failures: [], unavailableGroups: true, changed: false });
        expect(result.history.collection?.receipts).toHaveLength(2);
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("surfaces genuine group service failures without discarding existing receipts", async () => {
        const options = historyHarness();
        options.versions.getGroup.mockRejectedValue(new IntegrationError("Connection failed", "NETWORK_ERROR"));
        const result = await loadSubmissionHistory(options);
        expect(result.failures).toEqual(["Saved document details could not be loaded. Connection failed"]);
        expect(result.unavailableGroups).toBe(false);
        expect(result.history.collection?.receipts).toHaveLength(2);
    });

    it("does not adopt unbound legacy groups or invoke legacy cleanup for tenant history", async () => {
        const options = historyHarness();
        const result = await loadSubmissionHistory({ ...options, settings: {
            ...options.settings,
            tenantConnection: { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" }
        } });
        expect(result.changed).toBe(false);
        expect(options.groups.references).toHaveBeenCalledOnce();
        expect(options.versions.getGroup).not.toHaveBeenCalled();
        expect(options.workfront.getDeletionStatus).not.toHaveBeenCalled();
        expect(options.receipts.remove).not.toHaveBeenCalled();
    });

    it("loads only exact customer-bound group references and never auto-prunes tenant receipts or groups", async () => {
        const options = historyHarness();
        const tenantConnection = { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" };
        const reference = { id: group.id, workfrontHost: options.settings.workfrontHost, tenantConnection };
        options.groups.references.mockResolvedValueOnce([
            reference, { ...reference, id: "foreign", tenantConnection: { ...tenantConnection, connectionId: "foreign" } },
            { id: "legacy", workfrontHost: options.settings.workfrontHost }
        ]);
        const result = await loadSubmissionHistory({ ...options, settings: { ...options.settings, tenantConnection } });
        expect(result.groups).toHaveLength(1);
        expect(options.versions.getGroup).toHaveBeenCalledExactlyOnceWith(group.id);
        expect(options.workfront.getDeletionStatus).not.toHaveBeenCalled();
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("keeps customer-bound v2 receipts out of single-tenant cleanup even for the same host", async () => {
        const options = historyHarness();
        const history = await options.receipts.load();
        options.groups.references.mockResolvedValueOnce([]);
        options.receipts.load.mockResolvedValueOnce({ ...history, collection: {
            ...history.collection!, version: 2, receipts: history.collection!.receipts.map(receipt => ({
                ...receipt, tenantConnection: { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" }
            }))
        } });
        const result = await loadSubmissionHistory(options);
        expect(result.history.collection?.receipts).toHaveLength(group.files.length);
        expect(options.workfront.getDeletionStatus).not.toHaveBeenCalled();
        expect(options.receipts.remove).not.toHaveBeenCalled();
    });

    it("keeps all metadata until explicit consent, even when Workfront has deletion notifications", async () => {
        const options = historyHarness();
        options.workfront.getDeletionStatus.mockImplementation(async files => ({
            enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
        }));
        const result = await loadSubmissionHistory(options);
        expect(result).toMatchObject({ groups: [group], failures: [], changed: false });
        expect(result.history.collection?.receipts).toHaveLength(2);
        expect(options.workfront.getDeletionStatus).not.toHaveBeenCalled();
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("keeps legacy SessionID receipts without loading or altering version groups", async () => {
        const options = historyHarness();
        const result = await loadSubmissionHistory({
            ...options, settings: { ...options.settings, workfrontTokenType: "sessionID" }
        });
        expect(result).toMatchObject({ groups: [], failures: [], changed: false });
        expect(result.history.collection?.receipts).toHaveLength(2);
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.groups.references).not.toHaveBeenCalled();
        expect(options.versions.getGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });
});

async function deletionHarness() {
    const options = historyHarness();
    const history = await options.receipts.load();
    const link = collectDocumentLinks(options.settings, history.collection!.receipts, [group])[0]!;
    options.workfront.getDeletionStatus.mockImplementation(async files => ({
        enabled: true, deleted: files.map(file => ({ ...file, reason: "document" }))
    }));
    return { ...options, link };
}

describe("unified document links and confirmed metadata deletion", () => {
    it("shows one document across multiple version receipts and groups, without losing internal receipts", async () => {
        const options = historyHarness();
        const history = await options.receipts.load();
        const receipt = history.collection!.receipts[0]!;
        const older = { ...receipt, submissionId: "older", documentVersionId: "older", submittedAt: "2026-12-14T12:00:00Z" };
        const links = collectDocumentLinks(options.settings, [older, receipt], [group, { ...group, id: "second-group" }]);
        expect(links).toHaveLength(2);
        expect(links[0]?.receipts).toEqual([receipt, older]);
        expect(links[0]?.groupIds).toEqual([group.id, "second-group"]);
        expect(collectDocumentLinks(options.settings, [older, receipt], [])).toHaveLength(1);
        expect(collectDocumentLinks(options.settings, [older, receipt], [])[0]?.reference).toEqual(receipt);
    });

    it("does not merge matching filenames from different documents, hosts or customer connections", async () => {
        const options = historyHarness();
        const receipt = (await options.receipts.load()).collection!.receipts[0]!;
        expect(collectDocumentLinks(options.settings, [receipt,
            { ...receipt, documentId: "another-document" },
            { ...receipt, workfrontHost: "another.my.workfront.adobe.com" },
            { ...receipt, tenantConnection: { tenantId: "tenant", connectionId: "connection" } }
        ], [])).toHaveLength(4);
    });

    it("requires document evidence for every saved version and never authorizes cleanup for a live or restored document", async () => {
        const { link } = await deletionHarness();
        const evidence: DocumentDeletion[] = link.references.map(reference => ({ ...reference, reason: "document" }));
        expect(confirmedDocumentDeletion(link, evidence, false)?.reason).toBe("document");
        expect(confirmedDocumentDeletion(link, evidence, true)).toBeUndefined();
        expect(confirmedDocumentDeletion(link, [], false)).toBeUndefined();
        expect(confirmedDocumentDeletion(link, evidence.map(event => ({ ...event, reason: "version" })), false)).toBeUndefined();
        const newer = { ...link.reference, submissionId: "newer", documentVersionId: "newer" };
        expect(confirmedDocumentDeletion({ ...link, references: [...link.references, newer] }, evidence, false)).toBeUndefined();
    });

    it("reads tenant notifications in exact batches and never queries foreign or unbound records", async () => {
        const options = await deletionHarness();
        const tenantConnection = { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" };
        const references = Array.from({ length: 21 }, (_, index) => ({
            ...options.link.reference, tenantConnection, submissionId: `submission-${index}`
        }));
        options.workfront.getTenantDeletionEvidence.mockImplementation(async batch => ({
            evidence: batch.map((reference: ReceiptReference) => ({ ...reference, reason: "document",
                eventTime: { epochSecond: 1700000000, nano: 0 } }))
        }));
        const evidence = await readDocumentDeletions({ ...options.settings, tenantConnection },
            [...references, options.link.reference, { ...references[0]!, tenantConnection: { ...tenantConnection, connectionId: "foreign" } }],
            options.workfront);
        expect(options.workfront.getTenantDeletionEvidence.mock.calls.map(([batch]) => batch.length)).toEqual([20, 1]);
        expect(options.workfront.getTenantDeletionEvidence.mock.calls[0]![0][0]).toEqual({
            submissionId: "submission-0", documentId: "document-a", documentVersionId: "version-a"
        });
        expect(evidence).toHaveLength(21);
        expect(options.workfront.getDeletionStatus).not.toHaveBeenCalled();
    });

    it("uses only the current customer's bound evidence when confirming tenant metadata deletion", async () => {
        const options = await deletionHarness();
        const tenantConnection = { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" };
        const settings = { ...options.settings, tenantConnection };
        const history = await options.receipts.load();
        const collection = { ...history.collection!, receipts: history.collection!.receipts.map(receipt => ({ ...receipt, tenantConnection })) };
        const references = [{ id: group.id, workfrontHost: settings.workfrontHost, tenantConnection }];
        options.receipts.load.mockResolvedValue({ ...history, collection });
        options.groups.references.mockResolvedValue(references);
        options.workfront.getTenantDeletionEvidence.mockImplementation(async batch => ({
            ...tenantConnection, workfrontHost: settings.workfrontHost, imsOrgId: "organization",
            automaticCleanup: false, restorationStatus: "unverified",
            evidence: batch.map((reference: ReceiptReference) => ({ ...reference, reason: "document",
                eventTime: { epochSecond: 1700000000, nano: 0 } }))
        }));
        const link = collectDocumentLinks(settings, collection.receipts, [group])[0]!;
        await clearDeletedDocument({ ...options, settings, link });
        expect(options.workfront.getTenantDeletionEvidence).toHaveBeenCalledExactlyOnceWith([{
            submissionId: "old-a", documentId: "document-a", documentVersionId: "version-a"
        }]);
        expect(options.workfront.getDeletionStatus).not.toHaveBeenCalled();
        expect(options.receipts.remove.mock.calls[0]![1]).toEqual([expect.objectContaining({ tenantConnection })]);
    });

    it("prunes only the deleted document and its completed attempt items, preserving surviving and excluded files", async () => {
        const options = await deletionHarness();
        const completed: SubmissionGroup = { ...group, excluded: [{
            ...group.files[0]!, artifactId: "c", pageId: "c", documentId: "document-c", documentVersionId: "version-c"
        }], attempt: {
            id: "completed", state: "completed", items: group.files.map(file => ({ ...file, state: "submitted" }))
        } };
        options.versions.getGroup.mockResolvedValue(completed);
        await clearDeletedDocument(options);
        const saved = options.versions.saveGroup.mock.calls[0]![0];
        expect(saved.files).toEqual([group.files[1]]);
        expect(saved.excluded).toEqual(completed.excluded);
        expect(saved.attempt?.items.map(item => item.documentId)).toEqual(["document-b"]);
        expect(planVersionUpdate(saved, ["a", "b", "c"]).included.map(item => item.previous?.documentId))
            .toEqual([undefined, "document-b", "document-c"]);
        expect(options.receipts.remove).toHaveBeenCalledWith(expect.objectContaining({ expressDocumentId: "source" }), options.link.receipts);
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("clears the last Express group reference but retains its backend archive and operation journals", async () => {
        const options = await deletionHarness();
        const single = { ...group, files: [group.files[0]!] };
        options.versions.getGroup.mockResolvedValue(single);
        await clearDeletedDocument(options);
        expect(options.groups.forget).toHaveBeenCalledWith(single, options.settings.workfrontHost, undefined);
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect((await options.receipts.load()).collection?.receipts.map(receipt => receipt.documentId)).toEqual(["document-b"]);
    });

    it("can clear a document from excluded files without removing surviving document metadata", async () => {
        const options = await deletionHarness();
        options.versions.getGroup.mockResolvedValue({ ...group, files: [group.files[1]!], excluded: [group.files[0]!] });
        await clearDeletedDocument(options);
        expect(options.versions.saveGroup).toHaveBeenCalledWith(expect.objectContaining({
            files: [group.files[1]], excluded: []
        }));
    });

    it.each(["HTTP_404", "HTTP_403", "NETWORK_ERROR"])("preserves metadata when notification lookup fails with %s", async code => {
        const options = await deletionHarness();
        options.workfront.getDeletionStatus.mockRejectedValue(new IntegrationError("Lookup failed", code));
        await expect(clearDeletedDocument(options)).rejects.toThrow("Lookup failed");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("requires a document notification, not an old-version notification, an empty result or disabled tracking", async () => {
        for (const result of [{ enabled: false, deleted: [] }, { enabled: true, deleted: [] },
            { enabled: true, deleted: [{ ...group.files[0]!, reason: "version" as const }] }]) {
            const options = await deletionHarness();
            options.workfront.getDeletionStatus.mockResolvedValue(result);
            await expect(clearDeletedDocument(options)).rejects.toThrow("has not confirmed document deletion");
            expect(options.receipts.remove).not.toHaveBeenCalled();
            expect(options.versions.saveGroup).not.toHaveBeenCalled();
            expect(options.groups.forget).not.toHaveBeenCalled();
        }
    });

    it("supports tracked group files whose compact upload receipts were evicted", async () => {
        const options = await deletionHarness();
        options.receipts.load.mockResolvedValue({
            context: { expressDocumentId: "source", rootId: "root" }, copied: false, collection: undefined
        });
        await clearDeletedDocument(options);
        expect(options.versions.saveGroup).toHaveBeenCalledWith(expect.objectContaining({ files: [group.files[1]] }));
        expect(options.receipts.remove).not.toHaveBeenCalled();
    });

    it.each(["running", "partial"] as const)("preserves %s recovery and uncertain approval records after a deletion notification", async state => {
        const options = await deletionHarness();
        const pending = { ...group, attempt: { id: "attempt", state, items: [{
            artifactId: "artifact-a", submissionId: "pending-submission", templateId: "template",
            fileName: "Campaign.png", state: "unknown" as const, approvalUncertain: true
        }] } };
        options.versions.getGroup.mockResolvedValue(pending);
        await expect(clearDeletedDocument(options)).rejects.toThrow("unfinished update");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("preserves receipts on a revision conflict and never detaches a concurrent update", async () => {
        const options = await deletionHarness();
        options.versions.saveGroup.mockRejectedValue(new IntegrationError("Concurrent update", "VERSION_CONFLICT"));
        await expect(clearDeletedDocument(options)).rejects.toThrow("Concurrent update");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("does not forget a complete group reference if its revision changed during confirmation", async () => {
        const options = await deletionHarness();
        const single = { ...group, files: [group.files[0]!] };
        options.versions.getGroup.mockResolvedValueOnce(single).mockResolvedValueOnce({ ...single, revision: single.revision + 1 });
        await expect(clearDeletedDocument(options)).rejects.toThrow("submission changed in another panel");
        expect(options.groups.forget).not.toHaveBeenCalled();
        expect(options.receipts.remove).not.toHaveBeenCalled();
    });

    it("preserves copied-file metadata and foreign customer links without requesting deletion evidence", async () => {
        const options = await deletionHarness();
        const history = await options.receipts.load();
        options.receipts.load.mockResolvedValue({ ...history, copied: true });
        await expect(clearDeletedDocument(options)).rejects.toThrow("another Express document");
        await expect(clearDeletedDocument({ ...options, settings: { ...options.settings,
            tenantConnection: { tenantId: "tenant", connectionId: "connection" } } })).rejects.toThrow("registered Workfront account");
        expect(options.workfront.getDeletionStatus).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
        expect(options.receipts.remove).not.toHaveBeenCalled();
    });

    it("surfaces failed Express edits and preserves receipts for an inline retry", async () => {
        const options = await deletionHarness();
        options.versions.getGroup.mockResolvedValue({ ...group, files: [group.files[0]!] });
        options.groups.forget.mockRejectedValue(new Error("Read-only Express document"));
        await expect(clearDeletedDocument(options)).rejects.toThrow("Read-only Express document");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(await options.groups.references()).toHaveLength(1);
    });

    it("does not mutate either tracking system after source-document navigation", async () => {
        const options = await deletionHarness();
        options.ensureCurrent.mockRejectedValue(new Error("Document changed"));
        await expect(clearDeletedDocument(options)).rejects.toThrow("Document changed");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
        expect(options.groups.forget).not.toHaveBeenCalled();
    });

    it("rejects a newly recorded version before deleting any metadata", async () => {
        const options = await deletionHarness();
        const history = await options.receipts.load();
        options.receipts.load.mockResolvedValue({ ...history, collection: { ...history.collection!, receipts: [
            ...history.collection!.receipts, { ...history.collection!.receipts[0]!, submissionId: "newer", documentVersionId: "newer" }
        ] } });
        await expect(clearDeletedDocument(options)).rejects.toThrow("saved document version changed");
        expect(options.receipts.remove).not.toHaveBeenCalled();
        expect(options.versions.saveGroup).not.toHaveBeenCalled();
    });

    it("refuses cleanup when the document was restored or its current availability cannot be checked", async () => {
        const options = await deletionHarness();
        options.versions.context.mockResolvedValue({
            documentId: "document-a", documentVersionId: "restored", projectId: "project", name: "Restored", version: "2",
            approvalExists: false, pending: false, canRecall: false, canAddVersion: true
        });
        await expect(clearDeletedDocument(options)).rejects.toThrow("available in Workfront again");
        options.versions.context.mockRejectedValue(new IntegrationError("Access denied", "WORKFRONT_PERMISSION_DENIED"));
        await expect(clearDeletedDocument(options)).rejects.toThrow("Access denied");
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
