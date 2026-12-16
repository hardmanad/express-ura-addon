import { afterEach, describe, expect, it, vi } from "vitest";
import { approvalTemplateSchema } from "../src/contracts/approvals";
import { IntegrationError } from "../src/services/http";
import { canContinueApproval, continueApproval, submitFiles, waitForFrame } from "../src/workflows/submit";
import { FRAME_POLL_TIMEOUT_MS } from "../src/config";
import type { WorkfrontClient } from "../src/services/workfront";

const template = approvalTemplateSchema.parse({
    templateId: "template", name: "Review", stages: [{
        stageId: "review", name: "Review", participants: [
            { participantId: "user", participantType: "USER", participantRole: "approver" }
        ]
    }]
});
const context = {
    documentVersionId: "version", approvalExists: false, isApprovalActive: true,
    isEsmAsset: true, frameSyncStatus: true
};
afterEach(() => vi.useRealTimers());

describe("submission workflow", () => {
    it("confirms every upload and receipt before starting any approvals", async () => {
        const uploadDocument = vi.fn(async (_project: string, _blob: Blob, name: string) => ({
            ID: name, name, currentVersionID: `version-${name}`
        }));
        const onDocumentAttached = vi.fn().mockResolvedValue(undefined);
        const createApproval = vi.fn().mockResolvedValue({ approvalGuid: "approval" });
        const onUpdate = vi.fn();
        const result = await submitFiles({
            files: ["one.png", "two.png", "three.png"].map(name => ({ name, blob: new Blob([name]) })),
            projectId: "project", template, workfront: { uploadDocument },
            approvals: { getApproval: vi.fn(), createApproval }, onUpdate, onDocumentAttached
        });
        const firstApproval = createApproval.mock.invocationCallOrder[0]!;
        expect(uploadDocument).toHaveBeenCalledTimes(3);
        expect(createApproval).toHaveBeenCalledTimes(3);
        expect([...uploadDocument.mock.invocationCallOrder, ...onDocumentAttached.mock.invocationCallOrder]
            .every(order => order < firstApproval)).toBe(true);
        expect(onUpdate.mock.calls.some(([items]) => items.every((item: { phase: string }) => item.phase === "attached"))).toBe(true);
        expect(result.every(item => item.phase === "submitted")).toBe(true);
    });

    it("keeps successful uploads and starts no approvals when a later upload fails", async () => {
        const uploadDocument = vi.fn().mockResolvedValueOnce({ ID: "first", name: "one.png", currentVersionID: "v1" })
            .mockRejectedValueOnce(new IntegrationError("Upload rejected.", "UPLOAD_FAILED"));
        const createApproval = vi.fn();
        const result = await submitFiles({
            files: ["one.png", "two.png", "three.png"].map(name => ({ name, blob: new Blob([name]) })),
            projectId: "project", template, workfront: { uploadDocument },
            approvals: { getApproval: vi.fn(), createApproval }, onUpdate: vi.fn()
        });
        expect(result.map(item => item.phase)).toEqual(["attached", "failed", "pending"]);
        expect(result[0]?.document?.ID).toBe("first");
        expect(createApproval).not.toHaveBeenCalled();
        expect(uploadDocument).toHaveBeenCalledTimes(2);
    });

    it("records the attached document before approval and continues without re-uploading when metadata saving fails", async () => {
        const uploadDocument = vi.fn().mockResolvedValue({ ID: "document", name: "page.png", currentVersionID: "version" });
        const onDocumentAttached = vi.fn().mockRejectedValue(new Error("Metadata quota exceeded."));
        const createApproval = vi.fn().mockResolvedValue({
            submissionId: "submission", documentVersionId: "version", approvalGuid: "approval",
            templateId: "template", status: "pending review", isEsmAsset: true, frameSyncStatus: true
        });
        const result = await submitFiles({
            files: [{ name: "page.png", blob: new Blob(["one"]) }], projectId: "project", template,
            workfront: { uploadDocument }, approvals: { getApproval: vi.fn().mockResolvedValue(context), createApproval },
            onUpdate: vi.fn(), onDocumentAttached
        });
        expect(onDocumentAttached).toHaveBeenCalledWith(expect.objectContaining({ document: { ID: "document", name: "page.png", currentVersionID: "version" } }));
        expect(onDocumentAttached.mock.invocationCallOrder[0]).toBeLessThan(createApproval.mock.invocationCallOrder[0]!);
        expect(result[0]).toMatchObject({ phase: "submitted", receiptWarning: expect.stringContaining("Metadata quota exceeded") });
        expect(uploadDocument).toHaveBeenCalledTimes(1);
        expect(createApproval).toHaveBeenCalledTimes(1);
    });

    it.each([null, false])("creates approval immediately without polling when Frame.io sync is %s", async frameSyncStatus => {
        const approvals = {
            getApproval: vi.fn().mockResolvedValue({ ...context, frameSyncStatus }),
            createApproval: vi.fn().mockResolvedValue({
                documentVersionId: "version", approvalGuid: "approval", status: "pending review", frameSyncStatus
            })
        };
        const onUpdate = vi.fn();
        const result = await submitFiles({
            files: [{ name: "page.png", blob: new Blob(["one"]) }], projectId: "project", template,
            workfront: { uploadDocument: vi.fn().mockResolvedValue({ ID: "document", currentVersionID: "version" }) },
            approvals, onUpdate
        });
        expect(result[0]).toMatchObject({ phase: "submitted", frameSyncStatus });
        expect(result[0]?.frameWaitRequired).toBeUndefined();
        expect(approvals.createApproval).toHaveBeenCalledTimes(1);
        expect(approvals.getApproval).not.toHaveBeenCalled();
        expect(onUpdate.mock.calls.some(([items]) => items[0].phase === "waiting")).toBe(false);
    });

    it("waits and retries the same approval only after an explicit Workfront readiness rejection", async () => {
        vi.useFakeTimers();
        const approvals = {
            getApproval: vi.fn().mockResolvedValueOnce({ ...context, frameSyncStatus: null }).mockResolvedValue(context),
            createApproval: vi.fn().mockRejectedValueOnce(new IntegrationError("Not ready.", "FRAME_ASSET_NOT_READY"))
                .mockResolvedValue({ documentVersionId: "version", approvalGuid: "approval", status: "pending review" })
        };
        const uploadDocument = vi.fn().mockResolvedValue({ ID: "document", currentVersionID: "version" });
        const onUpdate = vi.fn();
        const running = submitFiles({
            files: [{ name: "page.png", blob: new Blob(["one"]) }], projectId: "project", template,
            workfront: { uploadDocument }, approvals, onUpdate
        });
        await vi.advanceTimersByTimeAsync(5000);
        const result = await running;
        expect(result[0]).toMatchObject({ phase: "submitted", frameWaitRequired: true });
        expect(approvals.createApproval.mock.invocationCallOrder[0]).toBeLessThan(approvals.getApproval.mock.invocationCallOrder[0]!);
        expect(approvals.getApproval).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval.mock.calls[0]).toEqual(approvals.createApproval.mock.calls[1]);
        expect(uploadDocument).toHaveBeenCalledTimes(1);
        expect(onUpdate.mock.calls.some(([items]) => items[0].phase === "waiting")).toBe(true);
    });

    it("retains the uploaded document and stops the batch on an uncertain approval write", async () => {
        const uploadDocument = vi.fn().mockResolvedValue({ ID: "document", name: "page.png", currentVersionID: "version" });
        const createApproval = vi.fn().mockRejectedValue(
            new IntegrationError("Verify the approval.", "APPROVAL_OUTCOME_UNKNOWN", true)
        );
        const result = await submitFiles({
            files: [
                { name: "page.png", blob: new Blob(["one"]) },
                { name: "page2.png", blob: new Blob(["two"]) }
            ],
            projectId: "project", template, workfront: { uploadDocument },
            approvals: { getApproval: vi.fn().mockResolvedValue(context), createApproval },
            onUpdate: vi.fn()
        });
        expect(result[0]).toMatchObject({ phase: "unknown", document: { ID: "document" } });
        expect(result[0]?.failedPhase).toBe("requesting");
        expect(canContinueApproval(result[0]!)).toBe(false);
        expect(result[1]?.phase).toBe("attached");
        expect(uploadDocument).toHaveBeenCalledTimes(2);
        expect(createApproval).toHaveBeenCalledTimes(1);
    });

    it("does not retry or wait when the proxy reports an existing approval", async () => {
        const approvals = {
            getApproval: vi.fn().mockResolvedValue({ ...context, approvalExists: true, approvalGuid: "existing" }),
            createApproval: vi.fn().mockRejectedValue(new IntegrationError("Already exists.", "APPROVAL_ALREADY_EXISTS"))
        };
        const result = await submitFiles({
            files: [{ name: "page.png", blob: new Blob(["one"]) }], projectId: "project", template,
            workfront: { uploadDocument: vi.fn().mockResolvedValue({ ID: "document", currentVersionID: "version" }) },
            approvals, onUpdate: vi.fn()
        });
        expect(result[0]).toMatchObject({ phase: "failed", failureCode: "APPROVAL_ALREADY_EXISTS" });
        expect(approvals.createApproval).toHaveBeenCalledTimes(1);
        expect(approvals.getApproval).not.toHaveBeenCalled();
    });

    it.each([null, false])("keeps polling after a readiness rejection while Frame.io sync is %s", async frameSyncStatus => {
        vi.useFakeTimers();
        const approvals = {
            getApproval: vi.fn().mockResolvedValue({ ...context, frameSyncStatus }),
            createApproval: vi.fn()
        };
        const check = expect(waitForFrame(approvals, "version", 10, 5)).rejects.toMatchObject({
            code: "FRAME_SYNC_NOT_READY", frameSyncStatus
        });
        await vi.advanceTimersByTimeAsync(10);
        await check;
        expect(approvals.createApproval).not.toHaveBeenCalled();
    });

    it("continues a confirmed conditional readiness timeout using the same uploaded version", async () => {
        vi.useFakeTimers();
        const uploadDocument = vi.fn().mockResolvedValue({ ID: "document", name: "page.mp4", currentVersionID: "version" });
        const approvals = {
            getApproval: vi.fn().mockResolvedValue({ ...context, frameSyncStatus: null }),
            createApproval: vi.fn().mockRejectedValueOnce(new IntegrationError("Not ready.", "FRAME_ASSET_NOT_READY")).mockResolvedValue({
                documentVersionId: "version", approvalGuid: "approval", status: "pending review"
            })
        };
        const running = submitFiles({
            files: [
                { name: "page.mp4", blob: new Blob(["one"]) },
                { name: "page2.mp4", blob: new Blob(["two"]) }
            ],
            projectId: "project", template, workfront: { uploadDocument }, approvals, onUpdate: vi.fn()
        });
        await vi.advanceTimersByTimeAsync(FRAME_POLL_TIMEOUT_MS);
        const result = await running;
        const stopped = result[0]!;
        expect(stopped).toMatchObject({
            phase: "failed", failedPhase: "waiting", failureCode: "FRAME_SYNC_NOT_READY", frameSyncStatus: null,
            document: { ID: "document", currentVersionID: "version" }
        });
        expect(canContinueApproval(stopped)).toBe(true);
        expect(result[1]?.phase).toBe("attached");
        expect(approvals.createApproval).toHaveBeenCalledTimes(1);
        const onUpdate = vi.fn();
        const continued = await continueApproval({ item: stopped, template, approvals, onUpdate });
        expect(continued.phase).toBe("submitted");
        expect(continued.message).toBeUndefined();
        expect(continued.failureCode).toBeUndefined();
        expect(approvals.createApproval).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval).toHaveBeenLastCalledWith(expect.objectContaining({
            documentVersionId: "version", submissionId: stopped.submissionId
        }));
        const next = await continueApproval({ item: result[1]!, template, approvals, onUpdate });
        expect(next.phase).toBe("submitted");
        expect(uploadDocument).toHaveBeenCalledTimes(2);
        expect(approvals.createApproval).toHaveBeenCalledTimes(3);
        expect(onUpdate.mock.calls.map(([item]) => item.phase)).toEqual(["requesting", "submitted", "requesting", "submitted"]);
        expect(continued.frameWaitRequired).toBe(false);
        expect(stopped.phase).toBe("failed");
    });

    it("does not retry if an approval appears while waiting after a readiness rejection", async () => {
        vi.useFakeTimers();
        const approvals = {
            getApproval: vi.fn().mockResolvedValue({ ...context, approvalExists: true, approvalGuid: "existing" }),
            createApproval: vi.fn().mockRejectedValue(new IntegrationError("Not ready.", "FRAME_ASSET_NOT_READY"))
        };
        const running = submitFiles({
            files: [{ name: "page.png", blob: new Blob(["one"]) }], projectId: "project", template,
            workfront: { uploadDocument: vi.fn().mockResolvedValue({ ID: "document", currentVersionID: "version" }) },
            approvals, onUpdate: vi.fn()
        });
        await vi.advanceTimersByTimeAsync(2500);
        const result = await running;
        expect(result[0]).toMatchObject({ phase: "failed", failedPhase: "waiting", message: expect.stringContaining("already exists") });
        expect(approvals.createApproval).toHaveBeenCalledTimes(1);
        expect(canContinueApproval(result[0]!)).toBe(false);
    });

    it("bounds readiness retries even if the context says ready but Workfront continues rejecting creation", async () => {
        vi.useFakeTimers();
        const approvals = {
            getApproval: vi.fn().mockResolvedValue(context),
            createApproval: vi.fn().mockRejectedValue(new IntegrationError("Not ready.", "FRAME_ASSET_NOT_READY"))
        };
        const running = submitFiles({
            files: [{ name: "page.png", blob: new Blob(["one"]) }], projectId: "project", template,
            workfront: { uploadDocument: vi.fn().mockResolvedValue({ ID: "document", currentVersionID: "version" }) },
            approvals, onUpdate: vi.fn()
        });
        await vi.advanceTimersByTimeAsync(FRAME_POLL_TIMEOUT_MS);
        const result = await running;
        expect(result[0]).toMatchObject({ phase: "failed", failedPhase: "waiting", failureCode: "FRAME_SYNC_NOT_READY" });
        expect(canContinueApproval(result[0]!)).toBe(true);
        expect(vi.getTimerCount()).toBe(0);
    });

    it("never retries a readiness-shaped error that requires write reconciliation", async () => {
        const approvals = {
            getApproval: vi.fn(),
            createApproval: vi.fn().mockRejectedValue(new IntegrationError("Uncertain.", "FRAME_ASSET_NOT_READY", true))
        };
        const result = await submitFiles({
            files: [{ name: "page.png", blob: new Blob(["one"]) }], projectId: "project", template,
            workfront: { uploadDocument: vi.fn().mockResolvedValue({ ID: "document", currentVersionID: "version" }) },
            approvals, onUpdate: vi.fn()
        });
        expect(result[0]?.phase).toBe("unknown");
        expect(approvals.createApproval).toHaveBeenCalledTimes(1);
        expect(approvals.getApproval).not.toHaveBeenCalled();
        expect(canContinueApproval(result[0]!)).toBe(false);
    });

    it("rejects continuation after an uncertain write without any service calls", async () => {
        const approvals = { getApproval: vi.fn(), createApproval: vi.fn() };
        await expect(continueApproval({
            item: {
                submissionId: "submission", fileName: "page.mp4", phase: "unknown",
                failedPhase: "requesting", failureCode: "APPROVAL_OUTCOME_UNKNOWN",
                document: { ID: "document", name: "page.mp4", currentVersionID: "version" }
            }, template, approvals, onUpdate: vi.fn()
        })).rejects.toMatchObject({ code: "CONTINUATION_NOT_ALLOWED" });
        expect(approvals.getApproval).not.toHaveBeenCalled();
        expect(approvals.createApproval).not.toHaveBeenCalled();
    });

    it("keeps staging reconciliation IDs visible and stops the batch after an uncertain transfer", async () => {
        const uploadDocument = vi.fn<WorkfrontClient["uploadDocument"]>(async (_project, _file, _name, options) => {
            if (!options?.submissionId) throw new Error("Missing submission ID.");
            options.onUpdate?.({
                submissionId: options.submissionId, uploadId: "upload", transferId: "transfer", jobId: "job"
            });
            throw new IntegrationError("Reconcile this upload.", "UPLOAD_STATUS_UNCONFIRMED", true, "request", "job");
        });
        const approvals = { getApproval: vi.fn(), createApproval: vi.fn() };
        const result = await submitFiles({
            files: [
                { name: "page.png", blob: new Blob(["one"]) },
                { name: "page2.png", blob: new Blob(["two"]) }
            ],
            projectId: "project", template, workfront: { uploadDocument }, approvals, onUpdate: vi.fn()
        });
        expect(result[0]).toMatchObject({
            phase: "unknown", requestId: "request",
            upload: { uploadId: "upload", transferId: "transfer", jobId: "job", submissionId: result[0]?.submissionId }
        });
        expect(result[1]?.phase).toBe("pending");
        expect(uploadDocument).toHaveBeenCalledTimes(1);
        expect(approvals.createApproval).not.toHaveBeenCalled();
    });
});
