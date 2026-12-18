import { z } from "zod";
import type { ExportFormat, ExportScope } from "../services/express";
import type { SubmissionReceipt } from "./receipts";

const id = z.string().min(1).max(256);
export const versionContextSchema = z.object({
    documentId: id, documentVersionId: id, name: z.string(), projectId: id, version: z.string(),
    approvalExists: z.boolean(), approvalGuid: id.optional(), status: z.string().optional(),
    templateId: id.optional(), pending: z.boolean(), canRecall: z.boolean(), canAddVersion: z.boolean(),
    blockedReason: z.string().optional()
});
export type VersionContext = z.infer<typeof versionContextSchema>;
export const groupFileSchema = z.object({
    artifactId: id, pageId: id.optional(), documentId: id, documentVersionId: id,
    fileName: z.string(), templateId: id, submissionId: id
});
export type GroupFile = z.infer<typeof groupFileSchema>;
export const attemptItemSchema = z.object({
    artifactId: id, submissionId: id, templateId: id,
    fileName: z.string(), pageId: id.optional(),
    state: z.enum(["pending", "uploading", "attached", "submitted", "failed", "unknown"]),
    approvalUncertain: z.boolean().optional(),
    documentId: id.optional(), documentVersionId: id.optional()
});
export const submissionGroupSchema = z.object({
    id, sourceDocumentId: id, projectId: id, projectName: z.string(),
    format: z.enum(["png", "jpg", "pdf", "mp4", "pptx"]),
    scope: z.enum(["currentPage", "entireDocument"]), pageCount: z.number().int().positive(),
    revision: z.number().int().nonnegative(), files: z.array(groupFileSchema).max(100),
    excluded: z.array(groupFileSchema).max(100).optional(),
    attempt: z.object({
        id, state: z.enum(["running", "partial", "completed"]), items: z.array(attemptItemSchema).max(100)
    }).optional()
});
export type SubmissionGroup = z.infer<typeof submissionGroupSchema>;
export const recoveryManifestSchema = z.object({
    format: submissionGroupSchema.shape.format, scope: submissionGroupSchema.shape.scope,
    pageCount: submissionGroupSchema.shape.pageCount,
    files: z.array(z.tuple([id, id, id, id.optional()])).max(20),
    excluded: z.array(z.tuple([id, id, id, id.optional()])).max(20)
}).strict();
export type RecoveryManifest = z.infer<typeof recoveryManifestSchema>;
export interface GroupReference {
    id: string; workfrontHost: string; tenantConnection?: SubmissionReceipt["tenantConnection"];
    recovery?: RecoveryManifest;
    recoveryPending?: boolean;
    recoveryUnavailable?: "metadata_quota" | "receipt_limit" | "unfinished_update" | "link_forgotten";
}

export function groupReference(group: SubmissionGroup, workfrontHost: string, tenantConnection?: GroupReference["tenantConnection"]): GroupReference {
    const base = { id: group.id, workfrontHost, ...(tenantConnection ? { tenantConnection } : {}) };
    if (!tenantConnection) return base;
    if (!group.files.length) {
        return { ...base, recoveryUnavailable: "unfinished_update" };
    }
    if (group.files.length + (group.excluded?.length ?? 0) > 20) return { ...base, recoveryUnavailable: "receipt_limit" };
    const entry = (file: GroupFile): RecoveryManifest["files"][number] =>
        file.pageId ? [file.documentId, file.documentVersionId, file.submissionId, file.pageId]
            : [file.documentId, file.documentVersionId, file.submissionId];
    return { ...base, recoveryPending: Boolean(group.attempt && group.attempt.state !== "completed"),
        recovery: { format: group.format, scope: group.scope, pageCount: group.pageCount,
        files: group.files.map(entry), excluded: (group.excluded ?? []).map(entry) } };
}
export interface GroupReferenceApi {
    forgetPreviousDocumentLink(context: import("./receipts").ReceiptContext,
        currentConnection: import("./receipts").ReceiptConnection,
        receipts: import("./receipts").ReceiptReference[], references: GroupReference[]): void;
    readGroupReferences(): { rootId: string; raw: string | undefined };
    rememberGroup(sourceDocumentId: string, rootId: string, reference: GroupReference): void;
    forgetGroup(sourceDocumentId: string, rootId: string, reference: GroupReference): void;
    reconnectGroup(context: import("./receipts").ReceiptContext, previous: GroupReference, replacement: GroupReference,
        receipts: { previous: import("./receipts").ReceiptReference[]; replacement: SubmissionReceipt }[]): void;
}
export const GROUPS_KEY = "workfrontVersionGroups.v1";
export function parseGroupReferences(raw: string | undefined, sourceDocumentId: string): GroupReference[] {
    if (raw === undefined) return [];
    const saved = z.object({
        version: z.literal(2).optional(),
        sourceDocumentId: id,
        groups: z.array(z.object({
            id, workfrontHost: z.string().regex(/^[a-z0-9-]+(?:\.my)?\.workfront(?:\.adobe)?\.com$/),
            tenantConnection: z.object({
                tenantId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
                connectionId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/)
            }).strict().optional(),
            recovery: recoveryManifestSchema.optional(),
            recoveryPending: z.boolean().optional(),
            recoveryUnavailable: z.enum(["metadata_quota", "receipt_limit", "unfinished_update", "link_forgotten"]).optional()
        }).strict()).max(20)
    }).strict().parse(JSON.parse(raw));
    if (saved.version !== 2 && saved.groups.some(group => group.tenantConnection)) {
        throw new Error("The document's saved group associations are unsupported. Saved links were kept.");
    }
    return saved.sourceDocumentId === sourceDocumentId ? saved.groups : [];
}
export function serializeGroupReferences(sourceDocumentId: string, groups: GroupReference[]): string {
    return JSON.stringify({ ...(groups.some(group => group.tenantConnection) ? { version: 2 } : {}), sourceDocumentId, groups });
}
export function isPageExport(format: ExportFormat): boolean {
    return format === "png" || format === "jpg";
}
export function sameTopology(group: Pick<SubmissionGroup, "format" | "scope">, format: ExportFormat, scope: ExportScope) {
    return group.format === format && group.scope === scope;
}
