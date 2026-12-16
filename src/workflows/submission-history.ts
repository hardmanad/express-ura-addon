import type { ConnectionSettings } from "../config";
import type { ReceiptReference } from "../contracts/receipts";
import type { SubmissionGroup } from "../contracts/versioning";
import { errorMessage } from "../services/http";
import type { DocumentReceipts, VersionGroups } from "../services/receipts";
import type { VersioningClient } from "../services/versioning";
import type { WorkfrontClient } from "../services/workfront";

export async function loadSubmissionHistory(options: {
    settings: Pick<ConnectionSettings, "workfrontHost" | "workfrontTokenType">;
    receipts: Pick<DocumentReceipts, "load" | "remove">;
    groups: Pick<VersionGroups, "references" | "forget">;
    versions: Pick<VersioningClient, "getGroup" | "saveGroup">;
    workfront: Pick<WorkfrontClient, "getDeletionStatus">;
    ensureCurrent: (sourceDocumentId: string) => Promise<void>;
}) {
    const { settings, receipts, groups, versions, workfront, ensureCurrent } = options;
    let history = await receipts.load();
    const loaded: SubmissionGroup[] = [];
    const failures: string[] = [];
    let changed = false;
    if (settings.workfrontTokenType === "Bearer") {
        for (const reference of (await groups.references()).filter(item => item.workfrontHost === settings.workfrontHost)) {
            try {
                const group = await versions.getGroup(reference.id);
                if (group.sourceDocumentId !== history.context.expressDocumentId) {
                    throw new Error("This submission group belongs to another Express document. Its link was kept.");
                }
                loaded.push(group);
            } catch (error) {
                failures.push(`A saved submission group could not be loaded. ${errorMessage(error)}`);
            }
        }
    }
    const pairKey = (file: { documentId: string; documentVersionId: string }) =>
        JSON.stringify([file.documentId, file.documentVersionId]);
    const candidates = [...new Map([
        ...(history.collection?.receipts.filter(item => item.workfrontHost === settings.workfrontHost) ?? []),
        ...loaded.flatMap(group => [...group.files, ...(group.excluded ?? [])])
    ].map(file => [pairKey(file), { documentId: file.documentId, documentVersionId: file.documentVersionId }])).values()];
    const deletedDocuments = new Set<string>();
    const deletedVersions = new Set<string>();
    try {
        for (let offset = 0; offset < candidates.length; offset += 20) {
            await ensureCurrent(history.context.expressDocumentId);
            const result = await workfront.getDeletionStatus(candidates.slice(offset, offset + 20));
            if (!result.enabled) return { history, groups: loaded, failures, changed };
            for (const deleted of result.deleted) {
                if (deleted.reason === "document") deletedDocuments.add(deleted.documentId);
                else deletedVersions.add(pairKey(deleted));
            }
        }
    } catch (error) {
        failures.push(`Automatic cleanup could not be checked. Saved links were kept. ${errorMessage(error)}`);
        return { history, groups: loaded, failures, changed };
    }
    const deleted = (file: { documentId: string; documentVersionId: string }) =>
        deletedDocuments.has(file.documentId) || deletedVersions.has(pairKey(file));
    const removedReceipts: ReceiptReference[] = history.collection?.receipts.filter(file =>
        file.workfrontHost === settings.workfrontHost && deleted(file)) ?? [];
    if (removedReceipts.length) {
        try {
            await ensureCurrent(history.context.expressDocumentId);
            const collection = await receipts.remove(history.context, removedReceipts);
            history = { ...history, collection };
            changed = true;
        } catch (error) {
            failures.push(`Workfront confirmed deletion, but its saved links could not be removed. ${errorMessage(error)}`);
        }
    }
    const remaining: SubmissionGroup[] = [];
    for (const group of loaded) {
        if (group.attempt && group.attempt.state !== "completed") {
            remaining.push(group);
            continue;
        }
        const files = group.files.filter(file => !deleted(file));
        const excluded = group.excluded?.filter(file => !deleted(file));
        const empty = !files.length && !excluded?.length;
        if (!empty && files.length === group.files.length && excluded?.length === group.excluded?.length) {
            remaining.push(group);
            continue;
        }
        let updated = group;
        try {
            await ensureCurrent(history.context.expressDocumentId);
            updated = await versions.saveGroup(empty ? group : { ...group, files, excluded });
            if (empty) {
                await ensureCurrent(history.context.expressDocumentId);
                await groups.forget(updated, settings.workfrontHost);
            } else remaining.push(updated);
            changed = true;
        } catch (error) {
            remaining.push(updated);
            failures.push(`A deleted submission could not be fully unlinked. Refresh before updating it. ${errorMessage(error)}`);
        }
    }
    return { history, groups: remaining, failures, changed };
}
