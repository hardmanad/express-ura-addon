import { afterEach, describe, expect, it, vi } from "vitest";
import { validateConnection } from "../src/config";
import { ApprovalProxyClient } from "../src/services/approval-proxy";
import { WorkfrontClient } from "../src/services/workfront";
import { VersioningClient } from "../src/services/versioning";

const settings = validateConnection({
    workfrontHost: "example.my.workfront.adobe.com",
    workfrontToken: "Bearer test-workfront-token",
    workfrontTokenType: "Bearer",
    workfrontProxyUrl: "https://example.adobeioruntime.net/api/v1/web/project/workfront-proxy",
    proxyUrl: "https://example.adobeioruntime.net/api/v1/web/project/approval-proxy",
    invocationToken: "test-invocation-token",
    imsOrgId: "test@AdobeOrg"
});
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" }
});
afterEach(() => { vi.unstubAllGlobals(); vi.restoreAllMocks(); vi.useRealTimers(); });

const proxyJson = (data: unknown) => json({ requestId: "request", data });
const apiJson = (data: unknown) => json({ requestId: "request", upstreamStatus: 200, delivery: "inline", data });
const file = new Blob(["image"], { type: "image/png" });
const prepared = {
    uploadId: "upload", fileName: "art.png", sizeBytes: file.size,
    upload: {
        url: "https://storage.example/staging?sig=test",
        method: "PUT", protocol: "azure-block-blob-put",
        headers: { "Content-Type": "image/png", "x-ms-blob-type": "BlockBlob" },
        successStatuses: [201], expiresAt: "2099-01-01T00:00:00Z"
    }
};
const dispatched = { uploadId: "upload", jobId: "job", state: "queued" };
const completed = {
    ...dispatched, state: "completed", fileName: "art.png", sizeBytes: file.size, handle: "temporary"
};
function uploadFetch() {
    return vi.fn()
        .mockResolvedValueOnce(proxyJson(prepared))
        .mockResolvedValueOnce(new Response(null, { status: 201 }))
        .mockResolvedValueOnce(proxyJson(dispatched))
        .mockResolvedValueOnce(proxyJson(completed));
}

describe("integration clients", () => {
    const tenantSettings = { ...settings, tenantConnection: {
        tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa"
    } };
    const tenantContext = {
        ...tenantSettings.tenantConnection, imsOrgId: "000000000000000000000001@AdobeOrg",
        workfrontHost: settings.workfrontHost,
        submission: { allowed: true, policy: "experimental-registration-v1", registrationCheckedAt: { DOCU: 1, DOCV: 1 } },
        upload: { maxBytes: 5, contentTypes: ["image/png"] }
    };

    it("returns historical tenant deletion evidence only for exact requested identities and never accepts automatic cleanup", async () => {
        const refs = [{
            submissionId: "550e8400-e29b-41d4-a716-446655440000",
            documentId: "d".repeat(32), documentVersionId: "e".repeat(32)
        }];
        const data = {
            ...tenantSettings.tenantConnection, imsOrgId: tenantContext.imsOrgId, workfrontHost: settings.workfrontHost,
            automaticCleanup: false, restorationStatus: "unverified",
            evidence: [{ ...refs[0], reason: "document", eventTime: { epochSecond: 1700000000, nano: 1 } }]
        };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(data));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
        expect(await client.getTenantDeletionEvidence(refs)).toEqual(data);
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({ operation: "getTenantDeletionEvidence", receipts: refs });
        expect(fetch.mock.calls[0]?.[1].headers).not.toHaveProperty("X-Workfront-Access-Token");
        for (const changes of [
            { automaticCleanup: true }, { restorationStatus: "verified" },
            { connectionId: "connection-other-aaaaaaaa" },
            { imsOrgId: "000000000000000000000002@AdobeOrg" },
            { evidence: [{ ...data.evidence[0], documentVersionId: "f".repeat(32) }] },
            { evidence: [{ ...data.evidence[0], submissionId: "550e8400-e29b-41d4-a716-446655440001" }] }
        ]) {
            fetch.mockResolvedValueOnce(proxyJson({ ...data, ...changes }));
            await expect(client.getTenantDeletionEvidence(refs)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
        expect(fetch).toHaveBeenCalledTimes(7);
    });

    it("validates fresh submission capabilities against the exact connection, host and organization without secondary credentials", async () => {
        const selected = { ...tenantSettings, imsOrgId: tenantContext.imsOrgId };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(tenantContext));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient(selected);
        expect(await client.getTenantSubmissionContext()).toEqual(tenantContext);
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({ operation: "getTenantSubmissionContext" });
        expect(fetch.mock.calls[0]?.[1].headers).not.toHaveProperty("X-Workfront-Access-Token");
        for (const changes of [
            { tenantId: "tenant-other-aaaaaaaa" }, { connectionId: "connection-other-aaaaaaaa" },
            { imsOrgId: "000000000000000000000002@AdobeOrg" }, { workfrontHost: "other.my.workfront.com" },
            { submission: { ...tenantContext.submission, allowed: false } },
            { upload: { maxBytes: 0, contentTypes: ["image/png"] } }, { access_token: "must-not-appear" }
        ]) {
            fetch.mockResolvedValueOnce(proxyJson({ ...tenantContext, ...changes }));
            await expect(client.getTenantSubmissionContext()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
    });

    it("pins recovery to the current tenant while supplying only the reviewed previous document association", async () => {
        const selected = { ...tenantSettings, imsOrgId: tenantContext.imsOrgId };
        const reference = { id: "00000000-0000-4000-8000-000000000001", workfrontHost: settings.workfrontHost,
            tenantConnection: { tenantId: "previous-tenant-aaaaaaaa", connectionId: "previous-connection-aaaaaaaa" } };
        const receipt = { submissionId: "00000000-0000-4000-8000-000000000002",
            documentId: "d".repeat(32), documentVersionId: "e".repeat(32), workfrontHost: settings.workfrontHost,
            tenantConnection: reference.tenantConnection, fileName: "Page.jpg", submittedAt: "2026-12-18T12:00:00Z",
            format: "jpg" as const, scope: "entireDocument" as const };
        const context = { documentId: receipt.documentId, documentVersionId: "f".repeat(32), projectId: "c".repeat(32),
            name: "Page.jpg", version: "2", approvalExists: false, pending: false, canRecall: false, canAddVersion: true };
        const bound = { ...selected.tenantConnection, imsOrgId: selected.imsOrgId, workfrontHost: selected.workfrontHost };
        const reconnected = { context, submissionId: "00000000-0000-4000-8000-000000000003",
            groupId: "00000000-0000-4000-8000-000000000004" };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson({ ...bound, result: { context } }))
            .mockResolvedValueOnce(proxyJson({ ...bound, result: reconnected }));
        vi.stubGlobal("fetch", fetch);
        const client = new VersioningClient(selected);
        expect(await client.inspectAssociation(reference, receipt)).toEqual(context);
        expect(await client.reconnectAssociation(reference, receipt, context.documentVersionId)).toEqual(reconnected);
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
            operation: "inspectDocumentAssociation", tokenType: "Bearer", workfrontHost: reference.workfrontHost,
            previousConnection: reference.tenantConnection, groupId: reference.id, submissionId: receipt.submissionId,
            documentId: receipt.documentId, documentVersionId: receipt.documentVersionId
        });
        expect(JSON.parse(fetch.mock.calls[1]?.[1].body).expectedVersionId).toBe(context.documentVersionId);
        for (const data of [
            { ...bound, result: { ...reconnected, context: { ...context, documentId: "other" } } },
            { ...bound, result: { ...reconnected, context: { ...context, documentVersionId: receipt.documentVersionId } } },
            { ...bound, connectionId: reference.tenantConnection.connectionId, result: reconnected }
        ]) {
            fetch.mockResolvedValueOnce(proxyJson(data));
            await expect(client.reconnectAssociation(reference, receipt, context.documentVersionId))
                .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
    });

    it("discovers status concurrency without upload readiness and validates limits and tenant binding", async () => {
        const data = {
            ...tenantSettings.tenantConnection, imsOrgId: tenantContext.imsOrgId, workfrontHost: settings.workfrontHost,
            submission: { allowed: false, code: "TENANT_SUBMISSION_NOT_READY",
                message: "New uploads are not ready.", deliveryStatus: "unverified" },
            upload: { concurrency: { perUser: 2, perTenant: 5 } }
        };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(data));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
        expect(await client.getStatusConcurrency()).toEqual({ perUser: 2, perTenant: 5 });
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
            operation: "getTenantContext", includeUploadConcurrency: true
        });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(fetch.mock.calls[0]?.[1].headers).not.toHaveProperty("X-Workfront-Access-Token");
        for (const changes of [
            { upload: undefined }, { upload: { concurrency: { perUser: 0, perTenant: 5 } } },
            { upload: { concurrency: { perUser: 6, perTenant: 5 } } },
            { upload: { concurrency: { perUser: 1.5, perTenant: 5 } } },
            { upload: { concurrency: { perUser: 3, perTenant: 51 } } },
            { connectionId: "connection-other-aaaaaaaa" }, { tenantId: "tenant-other-aaaaaaaa" },
            { imsOrgId: "000000000000000000000002@AdobeOrg" }, { workfrontHost: "other.my.workfront.com" }
        ]) {
            fetch.mockResolvedValueOnce(proxyJson({ ...data, ...changes }));
            await expect(client.getStatusConcurrency()).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
    });

    it("requests and validates advertised concurrency explicitly without adding a separate readiness call", async () => {
        const data = { ...tenantContext, upload: { ...tenantContext.upload, concurrency: { perUser: 3, perTenant: 6 } } };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(data));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
        expect((await client.getTenantSubmissionContext(true)).upload.concurrency).toEqual({ perUser: 3, perTenant: 6 });
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
            operation: "getTenantSubmissionContext", includeUploadConcurrency: true, includeWorkerAttachment: true, includeInlineUpload: true
        });
        for (const concurrency of [undefined, { perUser: 0, perTenant: 6 }, { perUser: 3.5, perTenant: 6 },
            { perUser: 7, perTenant: 6 }, { perUser: 3, perTenant: 51 }]) {
            fetch.mockResolvedValueOnce(proxyJson({ ...data, upload: { ...data.upload, concurrency } }));
            await expect(client.getTenantSubmissionContext(true)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
    });

    it.each([false, true])("uses a single transfer-and-attachment job when advertised (existing document: %s)", async version => {
        const document = { ID: "d".repeat(32), currentVersionID: "f".repeat(32), name: version ? "Original document" : "art.png" };
        const target = version ? { documentId: document.ID, documentVersionId: "e".repeat(32) } : undefined;
        const context = { ...tenantContext, upload: {
            ...tenantContext.upload, concurrency: { perUser: 3, perTenant: 6 }, workerAttachment: true
        } };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(context))
            .mockResolvedValueOnce(proxyJson(prepared)).mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(proxyJson(dispatched)).mockResolvedValueOnce(proxyJson({ ...completed, document }));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
        await client.getTenantSubmissionContext(true);
        const submissionId = crypto.randomUUID();
        await expect(client.uploadDocument("c".repeat(32), file, "art.png", {
            submissionId, operationId: submissionId, target
        })).resolves.toEqual(document);
        expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toMatchObject({
            operation: "prepareUpload", attachment: { projectId: "c".repeat(32),
                ...(target ? { documentId: target.documentId, expectedVersionId: target.documentVersionId } : {}) }
        });
        expect(fetch).toHaveBeenCalledTimes(5);
        const operations = fetch.mock.calls.filter(([, init]) => typeof init?.body === "string")
            .map(([, init]) => JSON.parse(init.body).operation);
        expect(operations).toEqual(["getTenantSubmissionContext", "prepareUpload", "finishUpload", "getUploadStatus"]);
    });

    it.each([false, true])("uploads and attaches eligible bytes in one inline request (existing document: %s)", async version => {
        const submissionId = crypto.randomUUID();
        const document = { ID: "d".repeat(32), currentVersionID: "f".repeat(32), name: version ? "Original document" : "art.png" };
        const target = version ? { documentId: document.ID, documentVersionId: "e".repeat(32) } : undefined;
        const result = { submissionId, uploadId: crypto.randomUUID(), jobId: crypto.randomUUID(), document };
        const context = { ...tenantContext, upload: { ...tenantContext.upload,
            concurrency: { perUser: 3, perTenant: 6 }, inlineMaxRequestBytes: 64 * 1024
        } };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(context)).mockResolvedValueOnce(proxyJson(result));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
        await client.getTenantSubmissionContext(true);
        const onUpdate = vi.fn();
        await expect(client.uploadDocument("c".repeat(32), file, "art.png", {
            submissionId, operationId: submissionId, target, onUpdate
        })).resolves.toEqual(document);
        expect(JSON.parse(fetch.mock.calls[1]?.[1].body)).toEqual({
            operation: "uploadInline", tokenType: "Bearer", submissionId,
            fileName: "art.png", contentType: "image/png", sizeBytes: file.size, contentBase64: btoa("image"),
            attachment: { projectId: "c".repeat(32),
                ...(target ? { documentId: target.documentId, expectedVersionId: target.documentVersionId } : {}) }
        });
        expect(onUpdate).toHaveBeenLastCalledWith({ submissionId, transferId: submissionId, uploadId: result.uploadId, jobId: result.jobId });
        expect(fetch.mock.calls[1]?.[1].headers).toHaveProperty("X-Workfront-Access-Token", "test-workfront-token");
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it.each([false, true])("uses the complete UTF-8 JSON boundary, including base64 and filename overhead (over limit: %s)", async overLimit => {
        const submissionId = crypto.randomUUID();
        const header = {
            operation: "uploadInline", tokenType: "Bearer", submissionId,
            fileName: "\u00e9.png", contentType: "image/png", sizeBytes: 49_000,
            attachment: { projectId: "c".repeat(32) }, contentBase64: ""
        };
        while (new TextEncoder().encode(JSON.stringify(header)).length % 4) header.fileName += "x";
        const size = (64 * 1024 - new TextEncoder().encode(JSON.stringify(header)).length) / 4 * 3 + (overLimit ? 1 : 0);
        const largeFile = new Blob([new Uint8Array(size)], { type: "image/png" });
        const document = { ID: "d".repeat(32), currentVersionID: "f".repeat(32), name: header.fileName };
        const context = { ...tenantContext, upload: { maxBytes: 100_000, contentTypes: ["image/png"],
            concurrency: { perUser: 3, perTenant: 6 }, workerAttachment: true, inlineMaxRequestBytes: 64 * 1024
        } };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(context));
        if (overLimit) {
            fetch.mockResolvedValueOnce(proxyJson({ ...prepared, fileName: header.fileName, sizeBytes: size }))
                .mockResolvedValueOnce(new Response(null, { status: 201 })).mockResolvedValueOnce(proxyJson(dispatched))
                .mockResolvedValueOnce(proxyJson({ ...completed, fileName: header.fileName, sizeBytes: size, document }));
        } else fetch.mockResolvedValueOnce(proxyJson({ submissionId, uploadId: crypto.randomUUID(), jobId: crypto.randomUUID(), document }));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
        await client.getTenantSubmissionContext(true);
        await expect(client.uploadDocument("c".repeat(32), largeFile, header.fileName, { submissionId })).resolves.toEqual(document);
        expect(JSON.parse(fetch.mock.calls[1]?.[1].body).operation).toBe(overLimit ? "prepareUpload" : "uploadInline");
        if (!overLimit) expect(new TextEncoder().encode(fetch.mock.calls[1]?.[1].body).length).toBe(64 * 1024);
        expect(fetch).toHaveBeenCalledTimes(overLimit ? 5 : 2);
    });

    it.each(["network", "timeout", "server-checkpoint", "gateway-timeout", "missing-document", "invalid-document", "wrong-submission", "wrong-target", "unchanged-version"])(
        "never retries or stages an ambiguous inline submission (%s)", async failure => {
            const submissionId = crypto.randomUUID();
            const target = { documentId: "d".repeat(32), documentVersionId: "e".repeat(32) };
            const result = {
                submissionId: failure === "wrong-submission" ? crypto.randomUUID() : submissionId,
                uploadId: crypto.randomUUID(), jobId: crypto.randomUUID(),
                document: failure === "missing-document" ? undefined : {
                    ID: failure === "invalid-document" ? "bad" : failure === "wrong-target" ? "a".repeat(32) : target.documentId,
                    currentVersionID: failure === "unchanged-version" ? target.documentVersionId : "f".repeat(32), name: "Original"
                }
            };
            const context = { ...tenantContext, upload: { ...tenantContext.upload,
                concurrency: { perUser: 3, perTenant: 6 }, inlineMaxRequestBytes: 64 * 1024
            } };
            const fetch = vi.fn().mockResolvedValueOnce(proxyJson(context));
            if (failure === "network") fetch.mockRejectedValueOnce(new TypeError("Connection lost"));
            else if (failure === "timeout") fetch.mockRejectedValueOnce(new DOMException("Timed out", "TimeoutError"));
            else if (failure === "server-checkpoint" || failure === "gateway-timeout") {
                fetch.mockResolvedValueOnce(json({ requestId: "request", error: {
                    code: failure === "server-checkpoint" ? "TENANT_UPLOAD_STORAGE_UNAVAILABLE" : "REQUEST_TIMEOUT",
                    message: "The request could not be confirmed.", jobId: result.jobId
                } }, failure === "server-checkpoint" ? 503 : 408));
            } else fetch.mockResolvedValueOnce(proxyJson(result));
            vi.stubGlobal("fetch", fetch);
            const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
            await client.getTenantSubmissionContext(true);
            const onUpdate = vi.fn();
            await expect(client.uploadDocument("c".repeat(32), file, "art.png", { submissionId, target, onUpdate }))
                .rejects.toMatchObject({ code: "INLINE_UPLOAD_OUTCOME_UNKNOWN", reconciliationRequired: true });
            if (failure === "server-checkpoint" || failure === "gateway-timeout") {
                expect(onUpdate).toHaveBeenLastCalledWith({ submissionId, transferId: submissionId, jobId: result.jobId });
            } else expect(onUpdate).toHaveBeenLastCalledWith({ submissionId, transferId: submissionId });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
    );

    it.each(["missing-document", "attachment-unknown"])("never falls back to browser attachment after an opted-in job (%s)", async failure => {
        const context = { ...tenantContext, upload: {
            ...tenantContext.upload, concurrency: { perUser: 3, perTenant: 6 }, workerAttachment: true
        } };
        const status = failure === "missing-document" ? completed : {
            ...completed, state: "outcomeUnknown",
            error: { code: "VERSION_OUTCOME_UNKNOWN", message: "Reconcile this attachment.", reconciliationRequired: true }
        };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(context))
            .mockResolvedValueOnce(proxyJson(prepared)).mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(proxyJson(dispatched)).mockResolvedValueOnce(proxyJson(status));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient({ ...tenantSettings, imsOrgId: tenantContext.imsOrgId });
        await client.getTenantSubmissionContext(true);
        await expect(client.uploadDocument("c".repeat(32), file, "art.png"))
            .rejects.toMatchObject({ reconciliationRequired: true });
        expect(fetch).toHaveBeenCalledTimes(5);
    });

    it("attaches tenant uploads through the narrow operation only and never sends handles or generic DOCU writes", async () => {
        const document = { ID: "d".repeat(32), currentVersionID: "e".repeat(32) };
        const fetch = uploadFetch().mockResolvedValueOnce(proxyJson(document));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(tenantSettings).uploadDocument("project", file, "art.png"))
            .resolves.toEqual({ ...document, name: "art.png" });
        expect(fetch).toHaveBeenCalledTimes(5);
        expect(JSON.parse(fetch.mock.calls[4]?.[1].body)).toEqual({
            operation: "attachTenantDocument", uploadId: "upload", projectId: "project"
        });
        expect(fetch.mock.calls[4]?.[1].headers).toHaveProperty("X-Workfront-Access-Token", "test-workfront-token");
    });

    it("preserves uncertain tenant attachments without replay, fallback or fabricated version IDs", async () => {
        for (const response of [
            () => Promise.reject(new TypeError("Connection lost")),
            () => Promise.resolve(proxyJson({ ID: "d".repeat(32), currentVersionID: "invalid" }))
        ]) {
            const fetch = uploadFetch().mockImplementationOnce(response);
            vi.stubGlobal("fetch", fetch);
            await expect(new WorkfrontClient(tenantSettings).uploadDocument("project", file, "art.png"))
                .rejects.toMatchObject({ code: "TENANT_ATTACHMENT_UNCONFIRMED", reconciliationRequired: true });
            expect(fetch).toHaveBeenCalledTimes(5);
        }
    });

    it("attaches tenant versions through scoped version operations without exposing a handle or generic REST mutation", async () => {
        const document = { ID: "d".repeat(32), currentVersionID: "f".repeat(32), name: "art.png" };
        const binding = { ...tenantSettings.tenantConnection, imsOrgId: settings.imsOrgId, workfrontHost: settings.workfrontHost };
        const fetch = uploadFetch().mockResolvedValueOnce(proxyJson({ ...binding, result: document }));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(tenantSettings).uploadDocument("project", file, "art.png", {
            operationId: "operation", submissionId: "operation", target: { documentId: document.ID, documentVersionId: "e".repeat(32) }
        })).resolves.toEqual(document);
        expect(JSON.parse(fetch.mock.calls[4]?.[1].body)).toEqual({
            operation: "attachVersion", operationId: "operation", submissionId: "operation", projectId: "project",
            fileName: "art.png", uploadId: "upload", jobId: "job", documentId: document.ID,
            expectedVersionId: "e".repeat(32), tokenType: "Bearer"
        });
        expect(fetch).toHaveBeenCalledTimes(5);
        expect(fetch.mock.calls[4]?.[1].body).not.toContain("temporary");
    });

    it("checks version-response customer binding and never falls back to an unscoped result", async () => {
        const result = {
            documentId: "document", documentVersionId: "version", name: "Art", projectId: "project", version: "1",
            approvalExists: false, pending: false, canRecall: false, canAddVersion: true
        };
        const binding = { ...tenantSettings.tenantConnection, imsOrgId: settings.imsOrgId, workfrontHost: settings.workfrontHost };
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson({ ...binding, result }));
        vi.stubGlobal("fetch", fetch);
        const client = new VersioningClient(tenantSettings);
        expect(await client.context("document")).toEqual(result);
        for (const changes of [
            { tenantId: "another" }, { connectionId: "another" }, { imsOrgId: "another" },
            { workfrontHost: "another.workfront.com" }, { result: { ...result, documentId: "another" } }
        ]) {
            fetch.mockResolvedValueOnce(proxyJson({ ...binding, result, ...changes }));
            await expect(client.context("document")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
        fetch.mockResolvedValueOnce(proxyJson(result));
        await expect(client.context("document")).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("checks deletion proofs without forwarding Workfront credentials and rejects unrelated confirmations", async () => {
        const receipts = [{ documentId: "document", documentVersionId: "version" }];
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson({
            enabled: true, deleted: [{ ...receipts[0], reason: "version" }]
        })).mockResolvedValueOnce(proxyJson({
            enabled: true, deleted: [{ documentId: "other", documentVersionId: "version", reason: "document" }]
        }));
        vi.stubGlobal("fetch", fetch);
        const client = new WorkfrontClient(settings);
        expect((await client.getDeletionStatus(receipts)).deleted).toHaveLength(1);
        expect(fetch.mock.calls[0]?.[1].headers).not.toHaveProperty("X-Workfront-Access-Token");
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({ operation: "getDeletionStatus", receipts });
        await expect(client.getDeletionStatus(receipts)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        fetch.mockResolvedValueOnce(proxyJson({ enabled: false, deleted: [] }));
        await expect(client.getDeletionStatus(receipts)).resolves.toEqual({ enabled: false, deleted: [] });
        fetch.mockResolvedValueOnce(proxyJson({ enabled: false, deleted: [{ ...receipts[0], reason: "document" }] }));
        await expect(client.getDeletionStatus(receipts)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("uses the ESM-only project search with explicit auth and cancellation", async () => {
        const fetch = vi.fn().mockResolvedValue(apiJson([{ ID: "project", name: "Art & design" }]));
        vi.stubGlobal("fetch", fetch);
        const controller = new AbortController();
        const projects = await new WorkfrontClient({ ...settings, workfrontTokenType: "sessionID" })
            .searchProjects("aRt &", controller.signal);
        expect(projects).toEqual([{ ID: "project", name: "Art & design" }]);
        expect(fetch.mock.calls[0]?.[0]).toBe(settings.workfrontProxyUrl);
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
            operation: "searchEsmProjects", tokenType: "sessionID", query: "aRt &"
        });
        expect(fetch.mock.calls[0]?.[1].headers).toMatchObject({
            Authorization: "Bearer test-invocation-token", "X-Workfront-Access-Token": "test-workfront-token"
        });
        controller.abort();
        expect(fetch.mock.calls[0]?.[1].signal.aborted).toBe(true);
    });

    it("keeps connection verification independent of ESM project availability", async () => {
        const fetch = vi.fn().mockResolvedValue(apiJson([]));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).verifyConnection()).resolves.toBeUndefined();
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toEqual({
            operation: "apiRequest", tokenType: "Bearer", method: "GET", path: "PROJ/search",
            query: { fields: "ID", $$LIMIT: 1, $$FIRST: 0 }
        });
    });

    it("stages raw bytes without tokens, polls the worker, then creates DOCU and reads its version through the proxy", async () => {
        const fetch = uploadFetch()
            .mockResolvedValueOnce(apiJson({ ID: "document" }))
            .mockResolvedValueOnce(apiJson({ ID: "document", currentVersionID: "version", name: "art.png" }));
        vi.stubGlobal("fetch", fetch);
        const onUpdate = vi.fn();
        const document = await new WorkfrontClient(settings).uploadDocument("project", file, "art.png", {
            submissionId: "submission", onUpdate
        });
        expect(document.currentVersionID).toBe("version");
        expect(fetch.mock.calls.map(call => call[0])).toEqual([
            settings.workfrontProxyUrl, prepared.upload.url, settings.workfrontProxyUrl,
            settings.workfrontProxyUrl, settings.workfrontProxyUrl, settings.workfrontProxyUrl
        ]);
        expect(fetch.mock.calls[1]?.[1]).toMatchObject({
            method: "PUT", body: file, credentials: "omit", redirect: "error", headers: prepared.upload.headers
        });
        expect(fetch.mock.calls[0]?.[1].headers).not.toHaveProperty("X-Workfront-Access-Token");
        expect(fetch.mock.calls[3]?.[1].headers).not.toHaveProperty("X-Workfront-Access-Token");
        expect(JSON.parse(fetch.mock.calls[0]?.[1].body)).toMatchObject({
            operation: "prepareUpload", fileName: "art.png", sizeBytes: 5, contentType: "image/png", submissionId: "submission"
        });
        const finish = JSON.parse(fetch.mock.calls[2]?.[1].body);
        expect(finish).toMatchObject({ operation: "finishUpload", tokenType: "Bearer", uploadId: "upload" });
        expect(JSON.parse(fetch.mock.calls[4]?.[1].body)).toMatchObject({
            operation: "apiRequest", method: "POST", path: "DOCU",
            body: { updates: { docObjCode: "PROJ", objID: "project", handle: "temporary",
                name: "art.png",
                description: "Submitted from Adobe Express using Workfront Approvals. Submission ID: submission",
                currentVersion: { version: "1", fileName: "art.png" } } }
        });
        expect(onUpdate).toHaveBeenLastCalledWith({
            submissionId: "submission", transferId: finish.transferId, uploadId: "upload", jobId: "job"
        });
    });

    it("marks an ambiguous document-creation failure for reconciliation without retrying", async () => {
        const fetch = uploadFetch().mockRejectedValueOnce(new TypeError("network unavailable"));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png"))
            .rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN", reconciliationRequired: true });
        expect(fetch).toHaveBeenCalledTimes(5);
    });

    it("uses the same generated submission ID in staging, updates and the document description", async () => {
        const fetch = uploadFetch()
            .mockResolvedValueOnce(apiJson({ ID: "document" }))
            .mockResolvedValueOnce(apiJson({ ID: "document", currentVersionID: "version", name: "art.png" }));
        vi.stubGlobal("fetch", fetch);
        const onUpdate = vi.fn();
        await new WorkfrontClient(settings).uploadDocument("project", file, "art.png", { onUpdate });
        const submissionId = JSON.parse(fetch.mock.calls[0]?.[1].body).submissionId;
        expect(submissionId).toMatch(/^[0-9a-f-]{36}$/);
        expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ submissionId }));
        expect(JSON.parse(fetch.mock.calls[4]?.[1].body).body.updates).toMatchObject({
            name: "art.png",
            description: `Submitted from Adobe Express using Workfront Approvals. Submission ID: ${submissionId}`,
            currentVersion: { version: "1", fileName: "art.png" }
        });
    });

    it("allows document-creation confirmation past the ordinary client deadline without retrying", async () => {
        vi.useFakeTimers();
        vi.spyOn(AbortSignal, "timeout").mockImplementation(milliseconds => {
            const controller = new AbortController();
            setTimeout(() => controller.abort(), milliseconds);
            return controller.signal;
        });
        const fetch = uploadFetch()
            .mockImplementationOnce((_url, init: RequestInit) => new Promise((resolve, reject) => {
                init.signal?.addEventListener("abort", () => reject(new DOMException("Aborted", "AbortError")), { once: true });
                setTimeout(() => resolve(apiJson({ ID: "document" })), 35_000);
            }))
            .mockResolvedValueOnce(apiJson({ ID: "document", currentVersionID: "version", name: "art.png" }));
        vi.stubGlobal("fetch", fetch);
        const running = new WorkfrontClient(settings).uploadDocument("project", file, "art.png");
        await vi.advanceTimersByTimeAsync(35_000);
        await expect(running).resolves.toMatchObject({ ID: "document", currentVersionID: "version" });
        expect(fetch).toHaveBeenCalledTimes(6);
        expect(fetch.mock.calls.filter(call => {
            if (call[1]?.method !== "POST") return false;
            const body = JSON.parse(call[1].body);
            return body.operation === "apiRequest" && body.method === "POST" && body.path === "DOCU";
        })).toHaveLength(1);
    });

    it("preserves the known document ID if version lookup fails after attachment", async () => {
        const fetch = uploadFetch()
            .mockResolvedValueOnce(apiJson({ ID: "document" }))
            .mockRejectedValueOnce(new TypeError("network unavailable"));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png"))
            .rejects.toMatchObject({
                code: "DOCUMENT_VERSION_UNAVAILABLE", reconciliationRequired: true,
                message: expect.stringContaining("Document document was attached")
            });
        expect(fetch).toHaveBeenCalledTimes(6);
    });

    it("validates the separate Workfront proxy URL before accepting connection details", () => {
        expect(() => validateConnection({ ...settings, workfrontProxyUrl: "http://example.test/action" })).toThrow("HTTPS");
        expect(() => validateConnection({ ...settings, workfrontProxyUrl: "https://example.test/action?token=value" })).toThrow("query");
    });

    it("does not dispatch or create a document when storage upload fails", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(prepared))
            .mockResolvedValueOnce(new Response(null, { status: 403 }));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png"))
            .rejects.toMatchObject({ code: "STORAGE_UPLOAD_FAILED", reconciliationRequired: false });
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("rejects a capability containing extra credential headers before sending bytes", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson({
            ...prepared, upload: { ...prepared.upload, headers: { ...prepared.upload.headers, Authorization: "unexpected" } }
        }));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png"))
            .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("stops an unconfirmed dispatch without repeating finishUpload", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(prepared))
            .mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockRejectedValueOnce(new TypeError("network unavailable"));
        vi.stubGlobal("fetch", fetch);
        const onUpdate = vi.fn();
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png", { onUpdate }))
            .rejects.toMatchObject({ code: "UPLOAD_OUTCOME_UNKNOWN", reconciliationRequired: true });
        expect(onUpdate).toHaveBeenLastCalledWith(expect.objectContaining({ uploadId: "upload" }));
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("reconciles an uncertain dispatch using its jobId without redispatching", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(prepared))
            .mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(json({ requestId: "dispatch-request", error: {
                code: "UPLOAD_DISPATCH_UNKNOWN", message: "Poll this job.", jobId: "job", reconciliationRequired: true
            } }, 502))
            .mockResolvedValueOnce(proxyJson(completed))
            .mockResolvedValueOnce(apiJson({ ID: "document" }))
            .mockResolvedValueOnce(apiJson({ ID: "document", currentVersionID: "version", name: "art.png" }));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png")).resolves.toMatchObject({ ID: "document" });
        expect(JSON.parse(fetch.mock.calls[3]?.[1].body)).toEqual({ operation: "getUploadStatus", jobId: "job" });
        expect(fetch).toHaveBeenCalledTimes(6);
    });

    it("polls queued jobs and refuses mismatched completed-file identities", async () => {
        vi.useFakeTimers();
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(prepared))
            .mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(proxyJson(dispatched))
            .mockResolvedValueOnce(proxyJson({ ...completed, state: "uploading" }))
            .mockResolvedValueOnce(proxyJson({ ...completed, uploadId: "other-upload" }));
        vi.stubGlobal("fetch", fetch);
        const result = new WorkfrontClient(settings).uploadDocument("project", file, "art.png").catch(error => error);
        await vi.advanceTimersByTimeAsync(2000);
        expect(await result).toMatchObject({ code: "INVALID_RESPONSE", reconciliationRequired: true, jobId: "job" });
        expect(fetch).toHaveBeenCalledTimes(5);
    });

    it("retains uncertain worker errors without creating a document", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(prepared))
            .mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(proxyJson(dispatched))
            .mockResolvedValueOnce(proxyJson({ ...completed, state: "outcomeUnknown",
                error: { code: "TRANSFER_UNKNOWN", message: "Check the job.", reconciliationRequired: true } }));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png"))
            .rejects.toMatchObject({ code: "TRANSFER_UNKNOWN", reconciliationRequired: true, jobId: "job" });
        expect(fetch).toHaveBeenCalledTimes(4);
    });

    it("treats loss of polling authorization as an unknown transfer, not a safe reupload", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(prepared))
            .mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(proxyJson(dispatched))
            .mockResolvedValueOnce(json({ requestId: "status-request", error: {
                code: "INVOCATION_AUTH_FAILED", message: "Expired token."
            } }, 401));
        vi.stubGlobal("fetch", fetch);
        await expect(new WorkfrontClient(settings).uploadDocument("project", file, "art.png"))
            .rejects.toMatchObject({ code: "UPLOAD_STATUS_UNCONFIRMED", reconciliationRequired: true, requestId: "status-request" });
        expect(fetch).toHaveBeenCalledTimes(4);
    });

    it("bounds status polling to twelve minutes without restarting the transfer", async () => {
        vi.useFakeTimers();
        const fetch = vi.fn().mockResolvedValueOnce(proxyJson(prepared))
            .mockResolvedValueOnce(new Response(null, { status: 201 }))
            .mockResolvedValueOnce(proxyJson(dispatched))
            .mockImplementation(async () => proxyJson({ ...completed, state: "queued" }));
        vi.stubGlobal("fetch", fetch);
        const result = new WorkfrontClient(settings).uploadDocument("project", file, "art.png").catch(error => error);
        await vi.advanceTimersByTimeAsync(12 * 60_000);
        expect(await result).toMatchObject({ code: "UPLOAD_STATUS_UNCONFIRMED", reconciliationRequired: true, jobId: "job" });
        expect(fetch).toHaveBeenCalledTimes(363);
        expect(fetch.mock.calls.slice(3).every(call => JSON.parse(call[1].body).operation === "getUploadStatus")).toBe(true);
    });

    it("keeps invocation auth separate from Workfront auth and preserves partial approval state", async () => {
        const fetch = vi.fn().mockResolvedValue(json({ requestId: "request", data: {
            documentVersionId: "version", approvalExists: false, isApprovalActive: true,
            isEsmAsset: true, frameSyncStatus: null
        } }));
        vi.stubGlobal("fetch", fetch);
        const context = await new ApprovalProxyClient(settings).getApproval("version");
        expect(context.frameSyncStatus).toBeNull();
        expect(fetch.mock.calls[0]?.[1].headers).toMatchObject({
            Authorization: "Bearer test-invocation-token",
            "X-Workfront-Access-Token": "test-workfront-token"
        });
        expect(fetch.mock.calls[0]?.[1].credentials).toBe("omit");
    });

    it("does not retry or report success for a timed-out approval write", async () => {
        const fetch = vi.fn().mockRejectedValue(new TypeError("timeout"));
        vi.stubGlobal("fetch", fetch);
        await expect(new ApprovalProxyClient(settings).createApproval({
            operation: "createApproval", documentVersionId: "version", templateId: "template",
            submissionId: "submission", paths: []
        })).rejects.toMatchObject({ code: "APPROVAL_OUTCOME_UNKNOWN", reconciliationRequired: true });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("rejects inconsistent proxy success envelopes", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ requestId: "request", data: {
            documentVersionId: "other-version", approvalExists: true, isApprovalActive: true,
            isEsmAsset: true, frameSyncStatus: true
        } })));
        await expect(new ApprovalProxyClient(settings).getApproval("version"))
            .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("rejects a template response for a different selection", async () => {
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(json({ requestId: "request", data: {
            template: { templateId: "different-template", name: "Other template" }
        } })));
        await expect(new ApprovalProxyClient(settings).getTemplate("selected-template"))
            .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });
});
