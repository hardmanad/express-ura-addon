import type { ExportFormat } from "../services/express";
import type { ConnectionSettings } from "../config";

export const RECEIPT_KEY = "workfrontApprovals.v1";
type TenantConnection = NonNullable<ConnectionSettings["tenantConnection"]>;
export interface SubmissionReceipt {
    submissionId: string;
    documentId: string;
    documentVersionId: string;
    workfrontHost: string;
    fileName: string;
    submittedAt: string;
    format: ExportFormat;
    scope: "currentPage" | "entireDocument";
    tenantConnection?: TenantConnection;
}

export interface ReceiptCollection {
    version: 1 | 2;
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

export type ReceiptReference = Pick<SubmissionReceipt, "submissionId" | "documentId" | "documentVersionId" | "workfrontHost" | "tenantConnection">;
export type ReceiptConnection = Pick<ReceiptReference, "workfrontHost" | "tenantConnection">;

function sameConnection(left: TenantConnection | undefined, right: TenantConnection | undefined): boolean {
    return left?.tenantId === right?.tenantId && left?.connectionId === right?.connectionId;
}

export function receiptMatchesConnection(receipt: Pick<ReceiptReference, "workfrontHost" | "tenantConnection">,
    settings: Pick<ConnectionSettings, "workfrontHost" | "tenantConnection">): boolean {
    return receipt.workfrontHost === settings.workfrontHost && sameConnection(receipt.tenantConnection, settings.tenantConnection);
}

export function sameReceipt(left: ReceiptReference, right: ReceiptReference): boolean {
    return left.submissionId === right.submissionId && left.documentId === right.documentId &&
        left.documentVersionId === right.documentVersionId && left.workfrontHost === right.workfrontHost &&
        sameConnection(left.tenantConnection, right.tenantConnection);
}

const fields = ["submissionId", "documentId", "documentVersionId", "workfrontHost", "fileName", "submittedAt", "format", "scope"];
function isObject(value: unknown): value is Record<string, unknown> {
    return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isConnection(value: unknown): value is TenantConnection {
    return isObject(value) && Object.keys(value).length === 2 &&
        typeof value.tenantId === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value.tenantId) &&
        typeof value.connectionId === "string" && /^[A-Za-z0-9_-]{16,128}$/.test(value.connectionId);
}

export function isReceiptConnection(value: unknown): value is ReceiptConnection {
    return isObject(value) && typeof value.workfrontHost === "string" &&
        /^[a-z0-9-]+(?:\.my)?\.workfront(?:\.adobe)?\.com$/.test(value.workfrontHost) &&
        (value.tenantConnection === undefined || isConnection(value.tenantConnection));
}

export function isReceiptReference(value: unknown): value is ReceiptReference {
    return isObject(value) && ["submissionId", "documentId", "documentVersionId", "workfrontHost"].every(key =>
        typeof value[key] === "string" && value[key].length > 0) &&
        (value.tenantConnection === undefined || isConnection(value.tenantConnection));
}

export function isReceipt(value: unknown): value is SubmissionReceipt {
    return isObject(value) && Object.keys(value).every(key => fields.includes(key) || key === "tenantConnection") &&
        (value.tenantConnection === undefined || isConnection(value.tenantConnection)) &&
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
        !["version", "expressDocumentId", "receipts", "omitted", ...(value.version === 2 ? ["connections"] : [])].includes(key)) ||
        (value.version !== 1 && value.version !== 2) || typeof value.expressDocumentId !== "string" || !value.expressDocumentId ||
        !Array.isArray(value.receipts) || value.receipts.length > 20 ||
        typeof value.omitted !== "number" || !Number.isSafeInteger(value.omitted) || value.omitted < 0) {
        throw new Error("The document's saved submission metadata is unsupported. It has not been overwritten.");
    }
    let receipts: unknown[] = value.receipts;
    if (value.version === 2) {
        const connections = value.connections;
        if (!Array.isArray(connections) || connections.length > 20 || !connections.every(isConnection) ||
            new Set(connections.map(connection => JSON.stringify([connection.tenantId, connection.connectionId]))).size !== connections.length) {
            throw new Error("The document's saved customer associations are invalid. Saved links were kept.");
        }
        receipts = receipts.map(receipt => {
            if (!isObject(receipt) || Object.keys(receipt).some(key => !fields.includes(key) && key !== "connection") ||
                (receipt.connection !== undefined && (!Number.isSafeInteger(receipt.connection) ||
                    typeof receipt.connection !== "number" || receipt.connection < 0 || receipt.connection >= connections.length))) {
                throw new Error("The document's saved customer association is invalid. Saved links were kept.");
            }
            const { connection, ...base } = receipt;
            return { ...base, ...(typeof connection === "number" ? { tenantConnection: connections[connection] } : {}) };
        });
    } else if (receipts.some(receipt => isObject(receipt) && Object.keys(receipt).some(key => !fields.includes(key)))) {
        throw new Error("The document's saved submission metadata is unsupported. It has not been overwritten.");
    }
    if (!receipts.every(isReceipt)) throw new Error("The document's saved submission receipts are invalid. Saved links were kept.");
    return {
        version: value.version, expressDocumentId: value.expressDocumentId, receipts, omitted: value.omitted
    };
}

export function serializeReceipts(collection: ReceiptCollection): string {
    if (collection.version === 1) return JSON.stringify(collection);
    const connections: TenantConnection[] = [];
    const receipts = collection.receipts.map(({ tenantConnection, ...receipt }) => {
        if (!tenantConnection) return receipt;
        let connection = connections.findIndex(value => sameConnection(value, tenantConnection));
        if (connection < 0) { connection = connections.length; connections.push(tenantConnection); }
        return { ...receipt, connection };
    });
    return JSON.stringify({ ...collection, receipts, connections });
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
        version: receipt.tenantConnection || (sameDocument && previous.version === 2) ? 2 : 1, expressDocumentId: documentId,
        receipts: [receipt, ...(sameDocument ? previous.receipts.filter(item => item.submissionId !== receipt.submissionId ||
            !receiptMatchesConnection(item, receipt)) : [])],
        omitted: sameDocument ? previous.omitted : 0
    };
    while ((collection.receipts.length > 20 || utf8Size(serializeReceipts(collection)) > availableBytes) &&
        collection.receipts.length > 1) {
        collection.receipts.pop();
        collection.omitted++;
    }
    if (utf8Size(serializeReceipts(collection)) > availableBytes) {
        throw new Error("The Express document has insufficient metadata space for this submission receipt.");
    }
    return collection;
}

export function reconnectReceipts(collection: ReceiptCollection, changes: {
    previous: ReceiptReference[]; replacement: SubmissionReceipt;
}[]): ReceiptCollection {
    if (!changes.length || changes.length > 20) throw new Error("Choose a complete saved bundle to reconnect.");
    let receipts = [...collection.receipts];
    for (const { previous, replacement } of changes) {
        if (!isReceipt(replacement) || !replacement.tenantConnection || !previous.length || previous.some(item =>
            !isReceiptReference(item) || !item.tenantConnection || item.documentId !== replacement.documentId ||
            item.workfrontHost !== replacement.workfrontHost || receiptMatchesConnection(item, replacement))) {
            throw new Error("The replacement association does not match the saved Workfront document.");
        }
        const remaining = previous.filter(item => receipts.some(receipt => sameReceipt(item, receipt)));
        const alreadySaved = receipts.some(receipt => JSON.stringify(receipt) === JSON.stringify(replacement));
        if (remaining.length !== previous.length && !(remaining.length === 0 && alreadySaved)) {
            throw new Error("Saved associations changed. Review the whole bundle again.");
        }
        receipts = receipts.filter(receipt => !previous.some(item => sameReceipt(item, receipt)) &&
            !sameReceipt(receipt, replacement));
        receipts.unshift(replacement);
    }
    return { ...collection, version: 2, receipts };
}
