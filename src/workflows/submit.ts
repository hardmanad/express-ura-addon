import { FRAME_POLL_INTERVAL_MS, FRAME_POLL_TIMEOUT_MS } from "../config";
import type { ApprovalTemplate, CreatedApproval } from "../contracts/approvals";
import type { ApprovalProxyClient } from "../services/approval-proxy";
import type { ExportFile } from "../services/express";
import { errorMessage, IntegrationError } from "../services/http";
import type { UploadedDocument, WorkfrontClient } from "../services/workfront";
import type { UploadReference } from "../contracts/uploads";
import { buildApprovalPaths } from "./approval-paths";
import { time } from "../services/timing";

export interface SubmissionItem {
    submissionId: string;
    fileName: string;
    phase: "pending" | "uploading" | "attached" | "waiting" | "requesting" | "submitted" | "failed" | "unknown";
    document?: UploadedDocument;
    upload?: UploadReference;
    requestId?: string;
    approval?: CreatedApproval;
    message?: string;
    receiptWarning?: string;
    failedPhase?: "uploading" | "waiting" | "requesting";
    failureCode?: string;
    frameSyncStatus?: boolean | null;
    frameWaitRequired?: boolean;
}
export type ApprovalService = Pick<ApprovalProxyClient, "getApproval" | "createApproval">;

class FrameNotReadyError extends IntegrationError {
    constructor(readonly frameSyncStatus: boolean | null) {
        super("Workfront rejected approval creation because Frame.io was not ready, and synchronization is still unconfirmed. Your file is attached, but approval has not been created. Use Continue approval without exporting or uploading another copy.",
            "FRAME_SYNC_NOT_READY");
    }
}

export async function waitForFrame(
    approvals: ApprovalService,
    documentVersionId: string,
    timeoutMs = FRAME_POLL_TIMEOUT_MS,
    intervalMs = FRAME_POLL_INTERVAL_MS
): Promise<void> {
    const deadline = Date.now() + timeoutMs;
    let lastStatus: boolean | null = null;
    do {
        const context = await approvals.getApproval(documentVersionId);
        if (!context.isApprovalActive) throw new Error("This document version is no longer current.");
        if (!context.isEsmAsset) throw new Error("The uploaded document is not an Adobe cloud storage asset.");
        if (context.userInfo && (!context.userInfo.isEditable || !context.userInfo.hasLicenseAccess)) {
            throw new Error("Your Workfront permissions or license do not allow creating this approval.");
        }
        if (context.approvalExists) throw new Error("An approval already exists for this document version. It was not changed.");
        if (context.frameSyncStatus === true) return;
        lastStatus = context.frameSyncStatus;
        if (Date.now() >= deadline) break;
        await new Promise(resolve => setTimeout(resolve, Math.min(intervalMs, deadline - Date.now())));
    } while (Date.now() <= deadline);
    throw new FrameNotReadyError(lastStatus);
}

function markFailure(item: SubmissionItem, error: unknown) {
    item.failedPhase = item.phase === "waiting" || item.phase === "requesting" ? item.phase : "uploading";
    item.phase = error instanceof IntegrationError && error.reconciliationRequired ? "unknown" : "failed";
    item.message = errorMessage(error);
    item.requestId = error instanceof IntegrationError ? error.requestId : undefined;
    item.failureCode = error instanceof IntegrationError ? error.code : undefined;
    if (error instanceof FrameNotReadyError) item.frameSyncStatus = error.frameSyncStatus;
}

export async function approveAttachedDocument(
    item: SubmissionItem, template: ApprovalTemplate, approvals: ApprovalService, publish: () => void
) {
    if (!item.document) throw new Error("The uploaded document reference is missing.");
    const request = {
        operation: "createApproval",
        documentVersionId: item.document.currentVersionID,
        templateId: template.templateId,
        submissionId: item.submissionId,
        paths: buildApprovalPaths(template, item.submissionId)
    } as const;
    let deadline: number | undefined;
    while (true) {
        item.phase = "requesting";
        publish();
        try {
            item.approval = await time("approval.create", () => approvals.createApproval(request), {
                submissionId: item.submissionId
            });
            item.frameSyncStatus = item.approval.frameSyncStatus;
            item.phase = "submitted";
            return;
        } catch (error) {
            if (!(error instanceof IntegrationError) || error.code !== "FRAME_ASSET_NOT_READY" ||
                error.reconciliationRequired) throw error;
        }
        deadline ??= Date.now() + FRAME_POLL_TIMEOUT_MS;
        item.phase = "waiting";
        item.frameWaitRequired = true;
        publish();
        if (Date.now() >= deadline) throw new FrameNotReadyError(item.frameSyncStatus ?? null);
        const delay = Math.min(FRAME_POLL_INTERVAL_MS, deadline - Date.now());
        await new Promise(resolve => setTimeout(resolve, delay));
        const documentVersionId = item.document.currentVersionID;
        const remainingMs = Math.max(0, deadline - Date.now());
        await time("approval.wait-for-frame",
            () => waitForFrame(approvals, documentVersionId, remainingMs),
            { submissionId: item.submissionId });
        item.frameSyncStatus = true;
    }
}

export function canContinueApproval(item: SubmissionItem): boolean {
    return Boolean(item.document) && !item.approval && (item.phase === "attached" ||
        (item.phase === "failed" && item.failedPhase === "waiting" && item.failureCode === "FRAME_SYNC_NOT_READY"));
}

export async function continueApproval(options: {
    item: SubmissionItem;
    template: ApprovalTemplate;
    approvals: ApprovalService;
    onUpdate: (item: SubmissionItem) => void;
}): Promise<SubmissionItem> {
    if (!canContinueApproval(options.item)) {
        throw new IntegrationError("Only a confirmed upload awaiting approval or a confirmed Frame.io readiness timeout can be continued.",
            "CONTINUATION_NOT_ALLOWED");
    }
    const item: SubmissionItem = {
        ...options.item, phase: "requesting", failedPhase: undefined, failureCode: undefined,
        message: undefined, requestId: undefined, frameSyncStatus: undefined, frameWaitRequired: false
    };
    const publish = () => options.onUpdate({ ...item });
    try {
        await approveAttachedDocument(item, options.template, options.approvals, publish);
    } catch (error) {
        markFailure(item, error);
    }
    publish();
    return item;
}

export async function submitFiles(options: {
    files: ExportFile[];
    projectId: string;
    template: ApprovalTemplate;
    workfront: Pick<WorkfrontClient, "uploadDocument">;
    approvals: ApprovalService;
    onUpdate: (items: SubmissionItem[]) => void;
    onDocumentAttached?: (item: SubmissionItem) => Promise<void>;
}): Promise<SubmissionItem[]> {
    const items: SubmissionItem[] = options.files.map(file => ({
        submissionId: crypto.randomUUID(),
        fileName: file.name,
        phase: "pending"
    }));
    const publish = () => options.onUpdate(items.map(item => ({ ...item })));
    publish();
    for (const [index, file] of options.files.entries()) {
        const item = items[index]!;
        try {
            buildApprovalPaths(options.template, item.submissionId);
            item.phase = "uploading";
            publish();
            item.document = await time("upload.total", () => options.workfront.uploadDocument(options.projectId, file.blob, file.name, {
                submissionId: item.submissionId,
                onUpdate: reference => { item.upload = reference; publish(); }
            }), { submissionId: item.submissionId, sizeBytes: file.blob.size });
            item.phase = "attached";
            try {
                await options.onDocumentAttached?.({ ...item });
            } catch (error) {
                item.receiptWarning = `Document attached, but its shared Express receipt could not be saved: ${errorMessage(error)} Keep the Workfront link below; do not re-upload just to save metadata.`;
            }
            publish();
        } catch (error) {
            markFailure(item, error);
            publish();
            return items;
        }
        publish();
    }
    for (const item of items) {
        try {
            await approveAttachedDocument(item, options.template, options.approvals, publish);
        } catch (error) {
            markFailure(item, error);
            publish();
            break;
        }
        publish();
    }
    return items;
}
