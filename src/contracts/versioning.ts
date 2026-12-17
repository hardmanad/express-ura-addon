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
export interface GroupReference {
    id: string; workfrontHost: string; tenantConnection?: SubmissionReceipt["tenantConnection"];
}
export interface GroupReferenceApi {
    readGroupReferences(): { rootId: string; raw: string | undefined };
    rememberGroup(sourceDocumentId: string, rootId: string, reference: GroupReference): void;
    forgetGroup(sourceDocumentId: string, rootId: string, reference: GroupReference): void;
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
            }).strict().optional()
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
