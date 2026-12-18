import { z } from "zod";
import { UPLOAD_POLL_INTERVAL_MS, UPLOAD_POLL_TIMEOUT_MS, type ConnectionSettings } from "../config";
import {
    dispatchedUploadSchema, inlineUploadSchema, preparedUploadSchema, uploadStatusSchema, type UploadReference
} from "../contracts/uploads";
import { IntegrationError, requestResponse } from "./http";
import { assertTenantBinding, requestProxy } from "./proxy";
import { VersioningClient } from "./versioning";
import { tenantSubmissionContextSchema, tenantDeletionEvidenceSchema, tenantConcurrencyContextSchema } from "../contracts/tenancy";
import type { ReceiptReference } from "../contracts/receipts";
import { EXPORT_CONTENT_TYPES } from "./express";
import { time } from "./timing";

const projectSchema = z.object({ ID: z.string().min(1), name: z.string() });
export type Project = z.infer<typeof projectSchema>;
const documentSchema = z.object({
    ID: z.string().regex(/^[a-zA-Z0-9_-]+$/),
    currentVersionID: z.string().min(1),
    name: z.string()
});
const tenantDocumentId = z.string().regex(/^[a-fA-F0-9]{32}$/);
const tenantDocumentSchema = z.object({ ID: tenantDocumentId, currentVersionID: tenantDocumentId }).strict();
export type UploadedDocument = z.infer<typeof documentSchema>;
const envelope = <T>(schema: z.ZodType<T>) => z.object({ requestId: z.string().min(1), data: schema });
const uncertainRequest = (error: unknown) => error instanceof IntegrationError &&
    (error.reconciliationRequired || ["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code) ||
        /^HTTP_5/.test(error.code));

export class WorkfrontClient {
    private workerAttachment = false;
    private inlineMaxRequestBytes = 0;
    constructor(private readonly settings: ConnectionSettings) {}

    private call<T>(body: object, schema: z.ZodType<T>, workfrontToken = false, signal?: AbortSignal, timeoutMs?: number) {
        return requestProxy(this.settings, this.settings.workfrontProxyUrl, body, envelope(schema),
            { workfrontToken, signal, timeoutMs });
    }

    async getStatusConcurrency() {
        const { data } = await this.call({
            operation: "getTenantContext", includeUploadConcurrency: true
        }, tenantConcurrencyContextSchema);
        assertTenantBinding(this.settings, data);
        return data.upload.concurrency;
    }

    async getTenantSubmissionContext(includeUploadConcurrency = false) {
        const { data } = await this.call({
            operation: "getTenantSubmissionContext",
            ...(includeUploadConcurrency ? {
                includeUploadConcurrency: true, includeWorkerAttachment: true, includeInlineUpload: true
            } : {})
        }, tenantSubmissionContextSchema);
        assertTenantBinding(this.settings, data);
        if (includeUploadConcurrency && !data.upload.concurrency) {
            throw new IntegrationError("The backend did not provide upload concurrency limits. Update the backend before submitting.", "INVALID_RESPONSE");
        }
        if (includeUploadConcurrency) {
            this.workerAttachment = data.upload.workerAttachment === true;
            this.inlineMaxRequestBytes = data.upload.inlineMaxRequestBytes ?? 0;
        }
        return data;
    }

    async getTenantDeletionEvidence(receipts: Pick<ReceiptReference, "submissionId" | "documentId" | "documentVersionId">[]) {
        const { data } = await this.call({ operation: "getTenantDeletionEvidence", receipts }, tenantDeletionEvidenceSchema);
        assertTenantBinding(this.settings, data);
        if (data.evidence.some(item => !receipts.some(receipt => item.submissionId === receipt.submissionId &&
            item.documentId === receipt.documentId && item.documentVersionId === receipt.documentVersionId))) {
            throw new IntegrationError("Deletion evidence did not match the saved submission.", "INVALID_RESPONSE");
        }
        return data;
    }

    private async apiRequest<T>(
        method: "GET" | "POST",
        path: string,
        query: Record<string, string | number>,
        schema: z.ZodType<T>,
        body?: object,
        signal?: AbortSignal
    ): Promise<T> {
        const response = await requestProxy(this.settings, this.settings.workfrontProxyUrl, {
            operation: "apiRequest", tokenType: this.settings.workfrontTokenType, method, path, query, body
        }, envelope(schema).extend({
            delivery: z.literal("inline"),
            upstreamStatus: z.number().int().min(200).max(299)
        }), { signal, timeoutMs: method === "POST" && path === "DOCU" ? 60_000 : undefined });
        return response.data;
    }

    async searchProjects(query: string, signal?: AbortSignal): Promise<Project[]> {
        const { data } = await this.call({
            operation: "searchEsmProjects", tokenType: this.settings.workfrontTokenType, query
        }, z.array(projectSchema), true, signal);
        return data;
    }

    async verifyConnection(): Promise<void> {
        await this.apiRequest("GET", "PROJ/search", {
            fields: "ID", $$LIMIT: 1, $$FIRST: 0
        }, z.array(projectSchema.pick({ ID: true })));
    }

    async getDeletionStatus(receipts: { documentId: string; documentVersionId: string }[]) {
        const pair = z.object({ documentId: z.string().min(1), documentVersionId: z.string().min(1) });
        const { data } = await this.call({
            operation: "getDeletionStatus", receipts
        }, z.object({
            enabled: z.boolean(),
            deleted: z.array(pair.extend({ reason: z.enum(["document", "version"]) })).max(20)
        }));
        if ((!data.enabled && data.deleted.length) || data.deleted.some(item =>
            !receipts.some(receipt => receipt.documentId === item.documentId && receipt.documentVersionId === item.documentVersionId))) {
            throw new IntegrationError("Deletion confirmation did not match the saved Workfront links.", "INVALID_RESPONSE");
        }
        return data;
    }

    private async waitForUpload(reference: UploadReference & { uploadId: string; jobId: string }, file: Blob, fileName: string) {
        const deadline = Date.now() + UPLOAD_POLL_TIMEOUT_MS;
        while (Date.now() < deadline) {
            let response: { requestId: string; data: z.infer<typeof uploadStatusSchema> };
            try {
                response = await this.call({
                    operation: "getUploadStatus", jobId: reference.jobId
                }, uploadStatusSchema, false, AbortSignal.timeout(deadline - Date.now()));
            } catch (error) {
                throw new IntegrationError(
                    "The upload job could not be confirmed. Reconcile its status before starting another submission.",
                    "UPLOAD_STATUS_UNCONFIRMED", true,
                    error instanceof IntegrationError ? error.requestId : undefined, reference.jobId
                );
            }
            const { data: status, requestId } = response;
            if (status.uploadId !== reference.uploadId || status.jobId !== reference.jobId ||
                status.fileName !== fileName || status.sizeBytes !== file.size) {
                throw new IntegrationError("The proxy returned a status for a different file.",
                    "INVALID_RESPONSE", true, requestId, reference.jobId);
            }
            if (status.state === "completed") return status;
            if (status.state === "failed" || status.state === "outcomeUnknown") {
                throw new IntegrationError(status.error.message, status.error.code,
                    status.state === "outcomeUnknown" || status.error.reconciliationRequired,
                    requestId, status.jobId);
            }
            await time("upload.poll-sleep", () => new Promise(resolve =>
                setTimeout(resolve, Math.max(0, Math.min(UPLOAD_POLL_INTERVAL_MS, deadline - Date.now())))), reference);
        }
        throw new IntegrationError("Upload polling timed out. Reconcile this job before submitting again.",
            "UPLOAD_STATUS_UNCONFIRMED", true, undefined, reference.jobId);
    }

    async uploadDocument(projectId: string, file: Blob, fileName: string, options: {
        submissionId?: string;
        onUpdate?: (reference: UploadReference) => void;
        operationId?: string;
        target?: { documentId: string; documentVersionId: string };
    } = {}): Promise<UploadedDocument> {
        const contentType = file.type || EXPORT_CONTENT_TYPES[fileName.split(".").at(-1)?.toLowerCase() ?? ""];
        if (!file.size || !contentType || /["/\\\u0000-\u001f\u007f]/.test(fileName) ||
            !fileName.length || new TextEncoder().encode(fileName).length > 255) {
            throw new IntegrationError("The exported file must be nonempty and have a supported type and a filename of at most 255 UTF-8 bytes.",
                "INVALID_UPLOAD_FILE");
        }
        const reference: UploadReference = {
            submissionId: options.submissionId ?? crypto.randomUUID(), transferId: crypto.randomUUID()
        };
        const workerAttachment = Boolean(this.settings.tenantConnection && this.workerAttachment);
        if ((workerAttachment || this.inlineMaxRequestBytes) && options.operationId && options.operationId !== reference.submissionId) {
            throw new IntegrationError("Worker attachment requires matching operation and submission IDs.", "INVALID_UPLOAD_FILE");
        }
        const publish = () => options.onUpdate?.({ ...reference });
        publish();
        if (this.settings.tenantConnection && this.inlineMaxRequestBytes &&
            4 * Math.ceil(file.size / 3) <= this.inlineMaxRequestBytes) {
            const body = await time("upload.inline-encode", async () => {
                const bytes = new Uint8Array(await file.arrayBuffer());
                let binary = "";
                for (const byte of bytes) binary += String.fromCharCode(byte);
                return {
                    operation: "uploadInline", tokenType: this.settings.workfrontTokenType,
                    submissionId: reference.submissionId, fileName, contentType, sizeBytes: file.size,
                    attachment: {
                        projectId, ...(options.target ? {
                            documentId: options.target.documentId, expectedVersionId: options.target.documentVersionId
                        } : {})
                    },
                    contentBase64: btoa(binary)
                };
            }, { ...reference, sizeBytes: file.size });
            if (new TextEncoder().encode(JSON.stringify(body)).length <= this.inlineMaxRequestBytes) {
                reference.transferId = reference.submissionId;
                publish();
                try {
                    const { data, requestId } = await this.call(body, inlineUploadSchema, true, undefined, 120_000);
                    if (data.submissionId !== reference.submissionId ||
                        (options.target && (data.document.ID !== options.target.documentId ||
                            data.document.currentVersionID === options.target.documentVersionId))) {
                        throw new IntegrationError("The inline result did not confirm the expected submission and attachment.",
                            "INVALID_RESPONSE", true, requestId, data.jobId);
                    }
                    reference.uploadId = data.uploadId;
                    reference.jobId = data.jobId;
                    publish();
                    return data.document;
                } catch (error) {
                    if (error instanceof IntegrationError && error.status !== undefined &&
                        z.string().uuid().safeParse(error.jobId).success) {
                        reference.jobId = error.jobId;
                        publish();
                    }
                    if (uncertainRequest(error) || (error instanceof IntegrationError &&
                        (error.status === 408 || (error.status !== undefined && error.status >= 500)))) throw new IntegrationError(
                        "Inline upload or attachment could not be confirmed. Reconcile this submission before uploading again.",
                        "INLINE_UPLOAD_OUTCOME_UNKNOWN", true,
                        error instanceof IntegrationError ? error.requestId : undefined,
                        error instanceof IntegrationError ? error.jobId : undefined
                    );
                    throw error;
                }
            }
        }
        const { data: prepared } = await this.call({
            operation: "prepareUpload", fileName, contentType, sizeBytes: file.size, submissionId: reference.submissionId,
            ...(workerAttachment ? { attachment: {
                projectId, ...(options.target ? { documentId: options.target.documentId, expectedVersionId: options.target.documentVersionId } : {})
            } } : {})
        }, preparedUploadSchema);
        reference.uploadId = prepared.uploadId;
        publish();
        if (prepared.fileName !== fileName || prepared.sizeBytes !== file.size ||
            prepared.upload.headers["Content-Type"] !== contentType) {
            throw new IntegrationError("The proxy returned staging details for a different file.", "INVALID_RESPONSE");
        }
        if (Date.parse(prepared.upload.expiresAt) <= Date.now()) {
            throw new IntegrationError("The staging capability has expired. No Workfront transfer was started.", "UPLOAD_CAPABILITY_EXPIRED");
        }
        const storage = await time("upload.storage-put", () => requestResponse(prepared.upload.url, {
            method: prepared.upload.method, headers: prepared.upload.headers, body: file
        }, 8 * 60_000), { ...reference, sizeBytes: file.size });
        if (!prepared.upload.successStatuses.some(status => status === storage.status)) {
            throw new IntegrationError(`Storage upload failed (HTTP ${storage.status}). No Workfront transfer was started.`,
                "STORAGE_UPLOAD_FAILED");
        }
        let jobId: string;
        try {
            const { data: dispatched } = await this.call({
                operation: "finishUpload", tokenType: this.settings.workfrontTokenType,
                uploadId: prepared.uploadId, transferId: reference.transferId
            }, dispatchedUploadSchema, true);
            if (dispatched.uploadId !== prepared.uploadId) {
                throw new IntegrationError("The proxy dispatched a different staging allocation.", "INVALID_RESPONSE");
            }
            jobId = dispatched.jobId;
        } catch (error) {
            if (error instanceof IntegrationError && error.jobId &&
                ["UPLOAD_DISPATCH_UNKNOWN", "UPLOAD_DISPATCH_UNCONFIRMED"].includes(error.code)) {
                jobId = error.jobId;
            } else if (uncertainRequest(error)) {
                throw new IntegrationError(
                    "Upload dispatch could not be confirmed. Reconcile the allocation and transfer IDs before submitting again.",
                    "UPLOAD_OUTCOME_UNKNOWN", true, error instanceof IntegrationError ? error.requestId : undefined
                );
            } else throw error;
        }
        reference.jobId = jobId;
        publish();
        const completed = await time("upload.poll-until-complete",
            () => this.waitForUpload({ ...reference, uploadId: prepared.uploadId, jobId }, file, fileName), reference);
        if (workerAttachment) {
            const document = completed.document;
            if (!document ||
                (options.target && (document.ID !== options.target.documentId || document.currentVersionID === options.target.documentVersionId))) {
                throw new IntegrationError("The worker did not confirm the expected document attachment. Reconcile this submission before retrying.",
                    "VERSION_OUTCOME_UNKNOWN", true);
            }
            return document;
        }
        const handle = completed.handle;
        if (this.settings.tenantConnection && !options.operationId) {
            try {
                const { data } = await this.call({
                    operation: "attachTenantDocument", uploadId: prepared.uploadId, projectId
                }, tenantDocumentSchema, true, undefined, 60_000);
                return { ...data, name: fileName };
            } catch (error) {
                if (uncertainRequest(error)) throw new IntegrationError(
                    `Attachment could not be confirmed. Keep the upload reference; do not upload again. ${error instanceof Error ? error.message : ""}`,
                    "TENANT_ATTACHMENT_UNCONFIRMED", true, error instanceof IntegrationError ? error.requestId : undefined
                );
                throw error;
            }
        }
        if (options.operationId) {
            try {
                const attached = await new VersioningClient(this.settings).attach({
                    operationId: options.operationId, submissionId: reference.submissionId, projectId, fileName,
                    uploadId: prepared.uploadId, jobId,
                    ...(options.target ? { documentId: options.target.documentId, expectedVersionId: options.target.documentVersionId } : {})
                });
                if (options.target && (attached.ID !== options.target.documentId || attached.currentVersionID === options.target.documentVersionId)) {
                    throw new IntegrationError("The new version did not match its target.", "INVALID_RESPONSE", true);
                }
                return attached;
            } catch (error) {
                if (uncertainRequest(error)) throw new IntegrationError(
                    "Version attachment could not be confirmed. Check this submission before uploading again.",
                    "VERSION_OUTCOME_UNKNOWN", true, error instanceof IntegrationError ? error.requestId : undefined
                );
                throw error;
            }
        }
        let documentId: string;
        try {
            const created = await this.apiRequest("POST", "DOCU", { fields: "ID" },
                z.object({ ID: documentSchema.shape.ID }), {
                    updates: { name: fileName, handle, docObjCode: "PROJ", objID: projectId,
                        description: `Submitted from Adobe Express using Workfront Approvals. Submission ID: ${reference.submissionId}`,
                        currentVersion: { version: "1", fileName } }
                });
            documentId = created.ID;
        } catch (error) {
            if (uncertainRequest(error)) {
                throw new IntegrationError(
                    "The document may have been attached. Check the Workfront project's documents before uploading again.",
                    "UPLOAD_OUTCOME_UNKNOWN", true, error instanceof IntegrationError ? error.requestId : undefined
                );
            }
            throw error;
        }
        try {
            const document = await this.apiRequest("GET", `DOCU/${documentId}`,
                { fields: "ID,name,currentVersionID" }, documentSchema);
            if (document.ID !== documentId) throw new IntegrationError("The proxy returned a different document.", "INVALID_RESPONSE");
            return document;
        } catch (error) {
            throw new IntegrationError(
                `Document ${documentId} was attached, but its version could not be read. Check Workfront before retrying.`,
                "DOCUMENT_VERSION_UNAVAILABLE", true, error instanceof IntegrationError ? error.requestId : undefined
            );
        }
    }
}
