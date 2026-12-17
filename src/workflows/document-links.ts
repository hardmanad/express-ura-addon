import type { ConnectionSettings } from "../config";
import { receiptMatchesConnection, sameReceipt, type ReceiptReference, type SubmissionReceipt } from "../contracts/receipts";
import type { SubmissionGroup } from "../contracts/versioning";
import { IntegrationError } from "../services/http";
import type { DocumentReceipts, VersionGroups } from "../services/receipts";
import type { WorkfrontClient } from "../services/workfront";
import type { VersioningClient } from "../services/versioning";

type Settings = Pick<ConnectionSettings, "workfrontHost" | "workfrontTokenType" | "tenantConnection">;
export type DocumentDeletion = ReceiptReference & {
    reason: "document" | "version";
    eventTime?: { epochSecond: number; nano: number };
};
export interface DocumentLink {
    key: string;
    reference: ReceiptReference;
    fileName: string;
    receipts: SubmissionReceipt[];
    references: ReceiptReference[];
    groupIds: string[];
}

export function documentLinkKey(reference: Pick<ReceiptReference, "workfrontHost" | "tenantConnection" | "documentId">) {
    return JSON.stringify([reference.workfrontHost, reference.tenantConnection?.tenantId,
        reference.tenantConnection?.connectionId, reference.documentId]);
}

export function collectDocumentLinks(settings: Settings, receipts: SubmissionReceipt[], groups: SubmissionGroup[]): DocumentLink[] {
    const links = new Map<string, DocumentLink>();
    function add(reference: ReceiptReference, fileName: string, groupId?: string, receipt?: SubmissionReceipt) {
        const key = documentLinkKey(reference);
        let link = links.get(key);
        if (!link) {
            link = { key, reference, fileName, receipts: [], references: [], groupIds: [] };
            links.set(key, link);
        }
        if (!link.references.some(item => sameReceipt(item, reference))) link.references.push(reference);
        if (groupId && !link.groupIds.includes(groupId)) link.groupIds.push(groupId);
        if (receipt) link.receipts.push(receipt);
    }
    for (const group of groups) {
        for (const file of [...group.files, ...(group.excluded ?? [])]) {
            add({ ...file, workfrontHost: settings.workfrontHost, tenantConnection: settings.tenantConnection }, file.fileName, group.id);
        }
    }
    for (const receipt of [...receipts].sort((a, b) => Date.parse(b.submittedAt) - Date.parse(a.submittedAt))) {
        add(receipt, receipt.fileName, undefined, receipt);
    }
    return [...links.values()];
}

export async function readDocumentDeletions(settings: Settings, references: ReceiptReference[],
    workfront: Pick<WorkfrontClient, "getTenantDeletionEvidence" | "getDeletionStatus">): Promise<DocumentDeletion[]> {
    const candidates = references.filter(reference => receiptMatchesConnection(reference, settings))
        .filter((reference, index, all) => all.findIndex(item => sameReceipt(item, reference)) === index);
    const evidence: DocumentDeletion[] = [];
    for (let offset = 0; offset < candidates.length; offset += 20) {
        const batch = candidates.slice(offset, offset + 20);
        if (settings.tenantConnection) {
            const result = await workfront.getTenantDeletionEvidence(batch.map(({ submissionId, documentId, documentVersionId }) =>
                ({ submissionId, documentId, documentVersionId })));
            for (const event of result.evidence) {
                const reference = batch.find(item => item.submissionId === event.submissionId &&
                    item.documentId === event.documentId && item.documentVersionId === event.documentVersionId);
                if (!reference) throw new Error("Workfront deletion evidence did not match a saved document.");
                evidence.push({ ...reference, reason: event.reason, eventTime: event.eventTime });
            }
        } else {
            const result = await workfront.getDeletionStatus(batch.map(({ documentId, documentVersionId }) =>
                ({ documentId, documentVersionId })));
            if (result.enabled) {
                for (const event of result.deleted) {
                    for (const reference of batch.filter(item =>
                        item.documentId === event.documentId && item.documentVersionId === event.documentVersionId)) {
                        evidence.push({ ...reference, reason: event.reason });
                    }
                }
            }
        }
    }
    return evidence;
}

export function confirmedDocumentDeletion(link: DocumentLink, evidence: DocumentDeletion[], documentAvailable: boolean) {
    if (documentAvailable || !link.references.length) return undefined;
    const matches = link.references.map(reference => evidence.find(event =>
        event.reason === "document" && sameReceipt(event, reference)));
    return matches.every(Boolean) ? matches[0] : undefined;
}

export async function clearDeletedDocument(options: {
    settings: Settings;
    link: DocumentLink;
    receipts: Pick<DocumentReceipts, "load" | "remove">;
    groups: Pick<VersionGroups, "references" | "forget">;
    versions: Pick<VersioningClient, "getGroup" | "saveGroup" | "context">;
    workfront: Pick<WorkfrontClient, "getTenantDeletionEvidence" | "getDeletionStatus">;
    ensureCurrent: (sourceDocumentId: string) => Promise<void>;
}) {
    const { settings, link, receipts, groups, versions, workfront, ensureCurrent } = options;
    if (!receiptMatchesConnection(link.reference, settings)) throw new Error("Connect to the document's registered Workfront account first.");
    const history = await receipts.load();
    await ensureCurrent(history.context.expressDocumentId);
    if (history.copied) throw new Error("This metadata belongs to another Express document. It was kept.");
    const loaded: SubmissionGroup[] = [];
    if (settings.workfrontTokenType === "Bearer") {
        for (const reference of (await groups.references()).filter(item => receiptMatchesConnection(item, settings))) {
            const group = await versions.getGroup(reference.id);
            if (group.sourceDocumentId !== history.context.expressDocumentId) throw new Error("A saved submission belongs to another Express document.");
            loaded.push(group);
        }
    }
    const current = collectDocumentLinks(settings, history.collection?.receipts ?? [], loaded).find(item => item.key === link.key);
    if (!current) throw new Error("The document's saved metadata changed. Refresh its status.");
    if (current.references.length !== link.references.length || current.references.some(reference =>
        !link.references.some(item => sameReceipt(item, reference)))) {
        throw new Error("A saved document version changed. Refresh and review the deletion again.");
    }
    const affected = loaded.filter(group => current.groupIds.includes(group.id));
    if (affected.some(group => group.attempt && (group.attempt.state !== "completed" ||
        group.attempt.items.some(item => item.state !== "submitted" || item.approvalUncertain)))) {
        throw new Error("This document has an unfinished update. Reconcile that update before clearing its metadata.");
    }
    const evidence = await readDocumentDeletions(settings, current.references, workfront);
    if (!confirmedDocumentDeletion(current, evidence, false)) {
        throw new Error("Workfront has not confirmed document deletion for these saved versions. Metadata was kept.");
    }
    if (settings.workfrontTokenType === "Bearer") {
        let available = false;
        try {
            await versions.context(current.reference.documentId);
            available = true;
        } catch (error) {
            if (!(error instanceof IntegrationError) ||
                !["WORKFRONT_NOT_FOUND", "DOCUMENT_VERSION_NOT_FOUND", "HTTP_404"].includes(error.code)) throw error;
        }
        if (available) throw new Error("This document is available in Workfront again. Its metadata was kept.");
    }
    for (const group of affected) {
        await ensureCurrent(history.context.expressDocumentId);
        const fresh = await versions.getGroup(group.id);
        if (fresh.revision !== group.revision) throw new Error("The submission changed in another panel. Refresh before confirming deletion.");
        const files = group.files.filter(file => file.documentId !== current.reference.documentId);
        const excluded = group.excluded?.filter(file => file.documentId !== current.reference.documentId);
        if (!files.length && !excluded?.length) {
            await groups.forget(group, settings.workfrontHost, settings.tenantConnection);
        } else {
            await versions.saveGroup({ ...group, files, excluded,
                ...(group.attempt ? { attempt: { ...group.attempt,
                    items: group.attempt.items.filter(item => item.documentId !== current.reference.documentId) } } : {})
            });
        }
    }
    await ensureCurrent(history.context.expressDocumentId);
    if (current.receipts.length) await receipts.remove(history.context, current.receipts);
}
