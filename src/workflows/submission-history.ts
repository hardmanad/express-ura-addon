import type { ConnectionSettings } from "../config";
import { receiptMatchesConnection } from "../contracts/receipts";
import type { SubmissionGroup } from "../contracts/versioning";
import { errorMessage, IntegrationError } from "../services/http";
import type { DocumentReceipts, VersionGroups } from "../services/receipts";
import type { VersioningClient } from "../services/versioning";

export const documentAccessMessage = "This document is unavailable. It may have been deleted, or your access may have changed.";

export function isDocumentAccessError(error: unknown): boolean {
    return error instanceof IntegrationError && [
        "DOCUMENT_VERSION_NOT_FOUND", "WORKFRONT_NOT_FOUND", "SUBMISSION_GROUP_NOT_FOUND", "HTTP_404",
        "UPSTREAM_PERMISSION_DENIED", "WORKFRONT_PERMISSION_DENIED", "TENANT_DOCUMENT_NOT_TRACKED", "HTTP_403"
    ].includes(error.code);
}

export async function loadDocumentStatuses<T>(options: {
    documentIds: string[];
    concurrency: number;
    isCurrent: () => boolean;
    load: (documentId: string) => Promise<T>;
    onLoaded: (documentId: string, value: T) => void;
    onError: (documentId: string, error: unknown) => void;
}) {
    if (!Number.isInteger(options.concurrency) || options.concurrency < 1 || options.concurrency > 50) {
        throw new Error("Status concurrency must be an integer between 1 and 50.");
    }
    let next = 0;
    await Promise.all(Array.from({ length: Math.min(options.concurrency, options.documentIds.length) }, async () => {
        while (options.isCurrent() && next < options.documentIds.length) {
            const documentId = options.documentIds[next++]!;
            let value: T;
            try {
                value = await options.load(documentId);
            } catch (error) {
                if (options.isCurrent()) options.onError(documentId, error);
                continue;
            }
            if (options.isCurrent()) options.onLoaded(documentId, value);
        }
    }));
}

export async function loadSubmissionHistory(options: {
    settings: Pick<ConnectionSettings, "workfrontHost" | "workfrontTokenType" | "tenantConnection">;
    receipts: Pick<DocumentReceipts, "load">;
    groups: Pick<VersionGroups, "references">;
    versions: Pick<VersioningClient, "getGroup">;
    ensureCurrent: (sourceDocumentId: string) => Promise<void>;
}) {
    const { settings, receipts, groups, versions, ensureCurrent } = options;
    const history = await receipts.load();
    const loaded: SubmissionGroup[] = [];
    const failures: string[] = [];
    let unavailableGroups = false;
    await ensureCurrent(history.context.expressDocumentId);
    const references = settings.workfrontTokenType === "Bearer" ? await groups.references() : [];
    if (settings.workfrontTokenType === "Bearer") {
        for (const reference of references.filter(item => receiptMatchesConnection(item, settings))) {
            try {
                const group = await versions.getGroup(reference.id);
                if (group.sourceDocumentId !== history.context.expressDocumentId) {
                    throw new Error("These saved document details belong to another Express document. Their metadata was kept.");
                }
                loaded.push(group);
            } catch (error) {
                if (isDocumentAccessError(error)) unavailableGroups = true;
                else failures.push(`Saved document details could not be loaded. ${errorMessage(error)}`);
            }
        }
    }
    await ensureCurrent(history.context.expressDocumentId);
    return { history, groups: loaded, references, failures, unavailableGroups, changed: false };
}
