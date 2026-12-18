import type { ConnectionSettings } from "../config";
import { receiptMatchesConnection, sameReceipt, type SubmissionReceipt } from "../contracts/receipts";
import { isPageExport, groupReference, submissionGroupSchema, type GroupReference, type SubmissionGroup, type VersionContext } from "../contracts/versioning";
import { IntegrationError } from "../services/http";
import type { DocumentReceipts, VersionGroups } from "../services/receipts";
import type { VersioningClient } from "../services/versioning";
import { loadDocumentStatuses } from "./submission-history";

export interface RecoveryFile {
    receipt: SubmissionReceipt;
    pageId?: string;
    excluded: boolean;
}
export interface RecoveryBundle {
    reference: GroupReference;
    files: RecoveryFile[];
    blockedReason?: string;
}

export function recoveryBundles(settings: ConnectionSettings, references: GroupReference[], receipts: SubmissionReceipt[]): RecoveryBundle[] {
    if (!settings.tenantConnection || settings.workfrontTokenType !== "Bearer") return [];
    return references.filter(reference => reference.tenantConnection && !receiptMatchesConnection(reference, settings)).map(reference => {
        const result: RecoveryBundle = { reference, files: [] };
        if (reference.workfrontHost !== settings.workfrontHost) {
            return { ...result, blockedReason: "This bundle belongs to another Workfront instance. Connect to that instance to continue." };
        }
        if (reference.recoveryPending) {
            return { ...result, blockedReason: "This bundle had an unfinished update. Its complete confirmed membership cannot be established; no associations were changed." };
        }
        if (!reference.recovery?.files.length) {
            if (reference.recoveryUnavailable === "link_forgotten") {
                return { ...result, blockedReason: "A document link from this bundle was forgotten. Its remaining links were kept, but the original bundle can no longer be reconnected." };
            }
            return { ...result, blockedReason: "The complete original bundle membership was not saved. This bundle cannot be safely reconnected; its old associations were kept." };
        }
        const manifest = reference.recovery;
        const members = [...manifest.files.map(file => ({ file, excluded: false })),
            ...manifest.excluded.map(file => ({ file, excluded: true }))];
        for (const { file: [documentId, documentVersionId, submissionId, pageId], excluded } of members) {
            const receipt = receipts.find(item => receiptMatchesConnection(item, reference) && item.documentId === documentId &&
                item.documentVersionId === documentVersionId && item.submissionId === submissionId);
            if (!receipt || receipt.format !== manifest.format || receipt.scope !== manifest.scope) {
                return { ...result, blockedReason: "A saved receipt is missing from this bundle. Every original member is required; no associations were changed." };
            }
            result.files.push({ receipt, pageId, excluded });
        }
        if (new Set(result.files.map(file => file.receipt.documentId)).size !== members.length ||
            members.length > 20 || (manifest.files.length > 1 && (!isPageExport(manifest.format) || manifest.scope !== "entireDocument"))) {
            result.blockedReason = "The original bundle layout could not be verified. Its saved associations were kept.";
        }
        return result;
    });
}

export async function reconnectBundle(options: {
    bundle: RecoveryBundle;
    settings: ConnectionSettings;
    reviewed: Record<string, VersionContext>;
    mappings: Record<string, string>;
    concurrency: number;
    versions: Pick<VersioningClient, "reconnectAssociation" | "saveGroup" | "getGroup">;
    receipts: Pick<DocumentReceipts, "load">;
    groups: Pick<VersionGroups, "references" | "reconnect">;
    isCurrent: () => boolean;
    ensureCurrent: (sourceDocumentId: string) => Promise<void>;
}) {
    const { bundle, settings, reviewed, mappings, versions, receipts, groups, ensureCurrent } = options;
    if (bundle.blockedReason || !bundle.reference.recovery || !bundle.files.length || !settings.tenantConnection) {
        throw new Error(bundle.blockedReason ?? "A complete original bundle is required.");
    }
    const manifest = bundle.reference.recovery;
    const projects = new Set(bundle.files.map(file => reviewed[file.receipt.documentId]?.projectId));
    if (projects.size !== 1 || projects.has(undefined)) throw new Error("Every bundle document must be reviewed in the same Workfront project.");
    const pageIds = bundle.files.filter(file => !file.excluded).map(file => mappings[file.receipt.documentId]);
    if (isPageExport(manifest.format) && (pageIds.some(id => !id) || new Set(pageIds).size !== pageIds.length)) {
        throw new Error("Confirm a different Express page for every included image document.");
    }
    const history = await receipts.load();
    if (history.copied || !history.collection) throw new Error("These associations cannot be recovered into a copied Express document.");
    const sourceDocumentId = history.context.expressDocumentId;
    await ensureCurrent(sourceDocumentId);
    if (!(await groups.references()).some(reference => JSON.stringify(reference) === JSON.stringify(bundle.reference)) ||
        bundle.files.some(file => !history.collection!.receipts.some(receipt => sameReceipt(receipt, file.receipt)))) {
        throw new Error("The saved bundle changed. Review it again before reconnecting.");
    }
    const results: Record<string, Awaited<ReturnType<VersioningClient["reconnectAssociation"]>>> = {};
    const failures: unknown[] = [];
    await loadDocumentStatuses({
        documentIds: bundle.files.map(file => file.receipt.documentId), concurrency: options.concurrency,
        isCurrent: options.isCurrent,
        load: async id => {
            await ensureCurrent(sourceDocumentId);
            return versions.reconnectAssociation(bundle.reference, bundle.files.find(file => file.receipt.documentId === id)!.receipt,
                reviewed[id]!.documentVersionId);
        },
        onLoaded: (id, value) => { results[id] = value; }, onError: (_id, error) => { failures.push(error); }
    });
    if (failures.length) throw failures[0];
    await ensureCurrent(sourceDocumentId);
    const values = Object.values(results);
    if (new Set(values.map(value => value.groupId)).size !== 1 ||
        values.some(value => value.context.projectId !== reviewed[value.context.documentId]?.projectId)) {
        throw new Error("The recovered bundle identities do not match the reviewed project.");
    }
    const files = bundle.files.map(file => {
        const result = results[file.receipt.documentId]!;
        return { artifactId: result.submissionId, ...(file.excluded ? file.pageId ? { pageId: file.pageId } : {}
            : isPageExport(manifest.format) ? { pageId: mappings[file.receipt.documentId]! } : {}),
        documentId: result.context.documentId, documentVersionId: result.context.documentVersionId,
        fileName: file.receipt.fileName, templateId: result.context.templateId ?? "unknown", submissionId: result.submissionId };
    });
    const group = submissionGroupSchema.parse({
        id: values[0]!.groupId, sourceDocumentId, projectId: values[0]!.context.projectId,
        projectName: "Reconnected Workfront project", format: manifest.format, scope: manifest.scope,
        pageCount: manifest.pageCount, revision: 0,
        files: files.filter((_file, index) => !bundle.files[index]!.excluded),
        excluded: files.filter((_file, index) => bundle.files[index]!.excluded)
    });
    let saved: SubmissionGroup;
    try { saved = await versions.saveGroup(group); }
    catch (error) {
        if (!(error instanceof IntegrationError) || error.code !== "VERSION_CONFLICT") throw error;
        saved = await versions.getGroup(group.id);
        if (JSON.stringify(submissionGroupSchema.parse({ ...saved, revision: 0 })) !== JSON.stringify(group)) {
            throw new Error("The recovered group has changed. Its newer state was kept; refresh before continuing.");
        }
    }
    await ensureCurrent(sourceDocumentId);
    await groups.reconnect(history.context, bundle.reference, groupReference(saved, settings.workfrontHost, settings.tenantConnection),
        bundle.files.map(file => {
            const result = results[file.receipt.documentId]!;
            return { previous: [file.receipt], replacement: { ...file.receipt, tenantConnection: settings.tenantConnection,
                submissionId: result.submissionId, documentVersionId: result.context.documentVersionId } };
        }));
    return saved;
}
