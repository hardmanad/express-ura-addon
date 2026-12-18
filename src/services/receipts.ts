import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { RuntimeType } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import { parseReceipts, type ReceiptApi, type ReceiptContext, type ReceiptConnection, type ReceiptReference, type SubmissionReceipt } from "../contracts/receipts";
import { parseGroupReferences, groupReference, type GroupReference, type GroupReferenceApi, type SubmissionGroup } from "../contracts/versioning";
import { time } from "./timing";

export class DocumentReceipts {
    constructor(private readonly sdk: AddOnSDKAPI) {}

    private sandbox() {
        const runtime = this.sdk.instance.runtime;
        if (!runtime.apiProxy) throw new Error("Document metadata is unavailable. Refresh the add-on in Express's development panel.");
        return runtime.apiProxy<ReceiptApi>(RuntimeType.documentSandbox);
    }

    async load() {
        const expressDocumentId = await this.sdk.app.document.id();
        if (!expressDocumentId) throw new Error("Express has not assigned this file a document ID yet. Wait for it to save, then refresh.");
        const api = await this.sandbox();
        const { rootId, raw } = await time("express.read-receipts", () => api.readReceipts());
        if (expressDocumentId !== await this.sdk.app.document.id()) {
            throw new Error("The Express document changed while reading submission metadata. Refresh the submission history.");
        }
        const collection = parseReceipts(raw);
        const copied = collection !== undefined && collection.expressDocumentId !== expressDocumentId;
        return {
            context: { expressDocumentId, rootId },
            copied,
            collection: copied ? undefined : collection
        };
    }

    async record(context: ReceiptContext, receipt: SubmissionReceipt) {
        if (context.expressDocumentId !== await this.sdk.app.document.id()) {
            throw new Error("The Express document changed. The uploaded file's receipt was not written to a different document.");
        }
        const api = await this.sandbox();
        return time("express.save-receipt", () => api.recordReceipt(context, receipt), {
            submissionId: receipt.submissionId
        });
    }

    async remove(context: ReceiptContext, receipts: ReceiptReference[]) {
        if (context.expressDocumentId !== await this.sdk.app.document.id()) {
            throw new Error("The Express document changed. Saved links were not removed from a different document.");
        }
        const api = await this.sandbox();
        return api.removeReceipts(context, receipts);
    }
}

export class VersionGroups {
    constructor(private readonly sdk: AddOnSDKAPI) {}
    private api() {
        const runtime = this.sdk.instance.runtime;
        if (!runtime.apiProxy) throw new Error("Document metadata is unavailable. Refresh the add-on.");
        return runtime.apiProxy<GroupReferenceApi>(RuntimeType.documentSandbox);
    }
    async forgetPreviousDocumentLink(context: ReceiptContext, currentConnection: ReceiptConnection,
        receipts: ReceiptReference[], references: GroupReference[]) {
        const api = await this.api();
        if (context.expressDocumentId !== await this.sdk.app.document.id()) {
            throw new Error("The Express document changed. The previous document link was kept.");
        }
        await api.forgetPreviousDocumentLink(context, currentConnection, receipts, references);
    }
    async references() {
        const sourceDocumentId = await this.sdk.app.document.id();
        if (!sourceDocumentId) throw new Error("Wait for the Express document to save.");
        const { raw } = await (await this.api()).readGroupReferences();
        if (sourceDocumentId !== await this.sdk.app.document.id()) throw new Error("The Express document changed.");
        return parseGroupReferences(raw, sourceDocumentId);
    }
    async remember(group: SubmissionGroup, workfrontHost: string, tenantConnection?: GroupReference["tenantConnection"]) {
        if (group.sourceDocumentId !== await this.sdk.app.document.id()) throw new Error("The Express document changed.");
        const api = await this.api();
        const { rootId } = await api.readGroupReferences();
        if (group.sourceDocumentId !== await this.sdk.app.document.id()) throw new Error("The Express document changed.");
        await time("express.save-group-reference", () => api.rememberGroup(group.sourceDocumentId, rootId, {
            ...groupReference(group, workfrontHost, tenantConnection)
        }), { groupId: group.id });
    }
    async reconnect(context: ReceiptContext, previous: GroupReference, replacement: GroupReference,
        receipts: { previous: ReceiptReference[]; replacement: SubmissionReceipt }[]) {
        if (context.expressDocumentId !== await this.sdk.app.document.id()) throw new Error("The Express document changed.");
        await (await this.api()).reconnectGroup(context, previous, replacement, receipts);
    }
    async forget(group: SubmissionGroup, workfrontHost: string, tenantConnection?: GroupReference["tenantConnection"]) {
        if (group.sourceDocumentId !== await this.sdk.app.document.id()) throw new Error("The Express document changed.");
        const api = await this.api();
        const { rootId } = await api.readGroupReferences();
        if (group.sourceDocumentId !== await this.sdk.app.document.id()) throw new Error("The Express document changed.");
        await api.forgetGroup(group.sourceDocumentId, rootId, { id: group.id, workfrontHost,
            ...(tenantConnection ? { tenantConnection } : {}) });
    }
}
