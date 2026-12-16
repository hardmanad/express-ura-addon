import type { ExportFormat } from "../services/express";

export const RECEIPT_KEY = "workfrontApprovals.v1";
export interface SubmissionReceipt {
    submissionId: string;
    documentId: string;
    documentVersionId: string;
    workfrontHost: string;
    fileName: string;
    submittedAt: string;
    format: ExportFormat;
    scope: "currentPage" | "entireDocument";
}

export interface ReceiptCollection {
    version: 1;
    expressDocumentId: string;
    receipts: SubmissionReceipt[];
    omitted: number;
}

export interface ReceiptContext {
    expressDocumentId: string;
    rootId: string;
}

export interface ReceiptApi {
    readReceipts(): { rootId: string; raw: string | undefined };
    recordReceipt(context: ReceiptContext, receipt: SubmissionReceipt): ReceiptCollection;
    removeReceipts(context: ReceiptContext, receipts: ReceiptReference[]): ReceiptCollection | undefined;
}

export type ReceiptReference = Pick<SubmissionReceipt, "submissionId" | "documentId" | "documentVersionId" | "workfrontHost">;

export function sameReceipt(left: ReceiptReference, right: ReceiptReference): boolean {
    return left.submissionId === right.submissionId && left.documentId === right.documentId &&
        left.documentVersionId === right.documentVersionId && left.workfrontHost === right.workfrontHost;
}

const fields = ["submissionId", "documentId", "documentVersionId", "workfrontHost", "fileName", "submittedAt", "format", "scope"];
function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function isReceipt(value: unknown): value is SubmissionReceipt {
    return isObject(value) && Object.keys(value).length === fields.length &&
        fields.every(key => typeof value[key] === "string" && value[key].length > 0 && value[key].length <= 256) &&
        typeof value.workfrontHost === "string" &&
        /^[a-z0-9-]+(?:\.my)?\.workfront(?:\.adobe)?\.com$/.test(value.workfrontHost) &&
        typeof value.submittedAt === "string" && Number.isFinite(Date.parse(value.submittedAt)) &&
        ["png", "jpg", "pdf", "mp4", "pptx"].includes(String(value.format)) &&
        (value.scope === "currentPage" || value.scope === "entireDocument");
}

export function parseReceipts(raw: string | undefined): ReceiptCollection | undefined {
    if (raw === undefined) return undefined;
    let value: unknown;
    try { value = JSON.parse(raw); } catch {
        throw new Error("The document's saved submission metadata is malformed. It has not been overwritten.");
    }
    if (!isObject(value) || Object.keys(value).some(key =>
        !["version", "expressDocumentId", "receipts", "omitted"].includes(key)) ||
        value.version !== 1 || typeof value.expressDocumentId !== "string" || !value.expressDocumentId ||
        !Array.isArray(value.receipts) || value.receipts.length > 20 || !value.receipts.every(isReceipt) ||
        typeof value.omitted !== "number" || !Number.isSafeInteger(value.omitted) || value.omitted < 0) {
        throw new Error("The document's saved submission metadata is unsupported. It has not been overwritten.");
    }
    return {
        version: 1, expressDocumentId: value.expressDocumentId, receipts: value.receipts, omitted: value.omitted
    };
}

export function utf8Size(value: string): number {
    let size = 0;
    for (const character of value) {
        const code = character.codePointAt(0)!;
        size += code <= 0x7f ? 1 : code <= 0x7ff ? 2 : code <= 0xffff ? 3 : 4;
    }
    return size;
}

export function mergeReceipt(
    raw: string | undefined, documentId: string, receipt: SubmissionReceipt, availableBytes: number
): ReceiptCollection {
    if (!isReceipt(receipt)) throw new Error("The submission receipt is invalid.");
    const previous = parseReceipts(raw);
    const sameDocument = previous?.expressDocumentId === documentId;
    const collection: ReceiptCollection = {
        version: 1, expressDocumentId: documentId,
        receipts: [receipt, ...(sameDocument ? previous.receipts.filter(item => item.submissionId !== receipt.submissionId) : [])],
        omitted: sameDocument ? previous.omitted : 0
    };
    while ((collection.receipts.length > 20 || utf8Size(JSON.stringify(collection)) > availableBytes) &&
        collection.receipts.length > 1) {
        collection.receipts.pop();
        collection.omitted++;
    }
    if (utf8Size(JSON.stringify(collection)) > availableBytes) {
        throw new Error("The Express document has insufficient metadata space for this submission receipt.");
    }
    return collection;
}
