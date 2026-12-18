import { z } from "zod";
import { hostSchema, organizationIdSchema } from "./tenancy";

const publicId = z.string().regex(/^[A-Za-z0-9_-]{16,128}$/);
export const organizationCleanupJobSchema = z.object({
    jobId: z.uuid(),
    status: z.enum(["blocked", "running", "complete"]),
    phase: z.enum(["draining_work", "removing_remote_subscriptions", "fencing", "removing_sessions",
        "removing_files", "removing_database", "removing_configuration", "finalizing", "completed"]),
    message: z.string().min(1).max(2048),
    blockers: z.array(z.enum(["SESSION_WRITERS_PENDING", "SUBSCRIPTION_WRITERS_PENDING",
        "SUBSCRIPTION_OPERATION_PENDING", "METADATA_WRITERS_PENDING", "WORK_PENDING",
        "CAPABILITIES_OUTSTANDING", "EXECUTIONS_DRAINING", "SUBSCRIPTION_OUTCOME_UNKNOWN",
        "CONTINUATION_IN_PROGRESS"])).max(9),
    retryAllowed: z.boolean(),
    automatic: z.literal(true).optional(),
    removeBy: z.iso.datetime().optional()
}).strict().refine(value => Boolean(value.automatic) === Boolean(value.removeBy));
export type OrganizationCleanupJob = z.infer<typeof organizationCleanupJobSchema>;

export const disabledOrganizationSchema = z.object({
    disabled: z.literal(true),
    systemAdmin: z.literal(false),
    imsOrgId: organizationIdSchema,
    workfrontHost: hostSchema
}).strict();

export const administratorDeletionSchema = z.object({
    disabled: z.literal(true),
    systemAdmin: z.literal(true),
    imsOrgId: organizationIdSchema,
    workfrontHost: hostSchema,
    tenantId: publicId,
    connectionId: publicId,
    revision: z.string().regex(/^[a-f0-9]{64}$/),
    deletion: z.object({
        supported: z.boolean(),
        consentRequired: z.boolean(),
        retentionDays: z.literal(30),
        job: organizationCleanupJobSchema.safeExtend({ status: z.enum(["blocked", "running"]) }).nullable()
    }).strict().refine(value => value.consentRequired || value.job !== null)
}).strict();

export const removedOrganizationSchema = disabledOrganizationSchema.extend({
    systemAdmin: z.literal(true),
    removed: z.literal(true),
    reconnectAllowed: z.literal(true),
    deletion: z.object({
        supported: z.literal(true),
        consentRequired: z.literal(false),
        retentionDays: z.literal(30),
        job: organizationCleanupJobSchema.safeExtend({
            status: z.literal("complete"), phase: z.literal("completed"),
            blockers: z.tuple([]), retryAllowed: z.literal(false)
        })
    }).strict()
}).strict();

export const organizationDeletionContextSchema = z.union([
    z.object({ disabled: z.literal(false) }).strict(),
    disabledOrganizationSchema,
    administratorDeletionSchema,
    removedOrganizationSchema
]);

export type OrganizationDeletionContext = z.infer<typeof organizationDeletionContextSchema>;
export type AdministratorDeletionContext = z.infer<typeof administratorDeletionSchema>;
