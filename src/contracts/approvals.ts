import { z } from "zod";

const id = z.string().min(1);
export const templateSummarySchema = z.object({ templateId: id, name: z.string() });
const triggerSchema = z.object({
    type: z.literal("activation"),
    when: z.enum(["onCreate", "onStagesComplete"]),
    parameters: z.object({
        stages: z.array(id).optional(),
        allowedDecisions: z.array(z.enum(["approved", "approved with changes", "reviewed"])).optional()
    }).strict().optional()
}).strict();
const structureSchema = z.object({
    stageId: id,
    parentIds: z.array(id).optional(),
    triggers: z.array(triggerSchema).optional()
}).strict();
const stageSchema = z.object({
    stageId: id,
    name: z.string(),
    participants: z.array(z.object({
        participantId: id,
        participantType: z.enum(["USER", "TEAMOB"]),
        participantRole: z.enum(["approver", "reviewer"]),
        participantMetadata: z.record(z.string(), z.unknown()).optional()
    })).min(1),
    deadlineBusinessDays: z.number().nonnegative().nullable().optional(),
    deadlineTimeOfDay: z.object({
        hours: z.number().int().min(0).max(23),
        minutes: z.number().int().min(0).max(59)
    }).nullable().optional(),
    deadlineDate: z.string().nullable().optional(),
    config: z.object({
        autoLockEnabled: z.boolean().optional(),
        isPrivate: z.boolean().optional(),
        deadlineCalculateOn: z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER).optional(),
        readOnlyOnApply: z.boolean().optional(),
        decisionRules: z.literal("onlyOneDecisionRequired").nullable().optional()
    }).strict().optional(),
    parentIds: z.array(id).optional(),
    triggers: z.array(triggerSchema).optional(),
    customMessage: z.string().max(500).nullable().optional()
}).strict();
export const approvalTemplateSchema = templateSummarySchema.extend({
    paths: z.array(z.object({
        pathId: id.optional(),
        name: z.string().optional(),
        stages: z.array(stageSchema).min(1),
        structure: z.array(structureSchema).optional()
    }).strict()).optional(),
    stages: z.array(stageSchema).optional(),
    structure: z.array(structureSchema).optional()
});
export const approvalContextSchema = z.object({
    documentVersionId: id,
    approvalExists: z.boolean(),
    approvalGuid: id.optional(),
    templateId: id.optional(),
    status: z.string().optional(),
    isApprovalActive: z.boolean(),
    isEsmAsset: z.boolean(),
    frameSyncStatus: z.boolean().nullable(),
    userInfo: z.object({
        isEditable: z.boolean(),
        hasLicenseAccess: z.boolean()
    }).optional()
});
export const createdApprovalSchema = z.object({
    submissionId: id,
    documentVersionId: id,
    approvalGuid: id,
    templateId: id,
    status: z.string(),
    isEsmAsset: z.boolean(),
    frameSyncStatus: z.boolean().nullable()
});
export interface ApprovalPath {
    pathId: string;
    name?: string;
    stages: z.infer<typeof stageSchema>[];
}
export type ApprovalTemplate = z.infer<typeof approvalTemplateSchema>;
export type TemplateSummary = z.infer<typeof templateSummarySchema>;
export type ApprovalContext = z.infer<typeof approvalContextSchema>;
export type CreatedApproval = z.infer<typeof createdApprovalSchema>;
export interface CreateApprovalRequest {
    operation: "createApproval";
    documentVersionId: string;
    templateId: string;
    submissionId: string;
    paths: ApprovalPath[];
}
