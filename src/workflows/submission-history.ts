import type { ConnectionSettings } from "../config";
import { receiptMatchesConnection } from "../contracts/receipts";
import type { SubmissionGroup } from "../contracts/versioning";
import { errorMessage, IntegrationError } from "../services/http";
import type { DocumentReceipts, VersionGroups } from "../services/receipts";
import type { VersioningClient } from "../services/versioning";

export const documentAccessMessage = "This file has been exported to Workfront, but you don't have permission to access it. Please contact a system administrator for help with permissions.";

export function isDocumentAccessError(error: unknown): boolean {
    return error instanceof IntegrationError && [
        "DOCUMENT_VERSION_NOT_FOUND", "WORKFRONT_NOT_FOUND", "SUBMISSION_GROUP_NOT_FOUND", "HTTP_404",
        "UPSTREAM_PERMISSION_DENIED", "WORKFRONT_PERMISSION_DENIED", "TENANT_DOCUMENT_NOT_TRACKED", "HTTP_403"
    ].includes(error.code);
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
    if (settings.workfrontTokenType === "Bearer") {
        for (const reference of (await groups.references()).filter(item => receiptMatchesConnection(item, settings))) {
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
    return { history, groups: loaded, failures, unavailableGroups, changed: false };
}
