import { z } from "zod";

export const organizationIdSchema = z.string().regex(/^[a-fA-F0-9]{24}@AdobeOrg$/);
export const hostSchema = z.string().regex(/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.my\.workfront\.(?:adobe\.com|com)$/);
export const tenantConnectionSchema = z.object({
    serviceMode: z.enum(["singleTenant", "multiTenant"]),
    registered: z.literal(true),
    tenantId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
    connectionId: z.string().regex(/^[A-Za-z0-9_-]{16,128}$/),
    imsOrgId: organizationIdSchema,
    workfrontHost: hostSchema,
    submission: z.object({
        allowed: z.literal(false),
        code: z.literal("TENANT_SUBMISSION_NOT_READY"),
        message: z.string().min(1),
        deliveryStatus: z.literal("unverified")
    }).strict()
}).strict();

const uploadConcurrencySchema = z.object({
    perUser: z.number().int().min(1).max(50),
    perTenant: z.number().int().min(1).max(50)
}).strict().refine(value => value.perUser <= value.perTenant);

export const tenantConcurrencyContextSchema = tenantConnectionSchema
    .omit({ serviceMode: true, registered: true })
    .extend({ upload: z.object({ concurrency: uploadConcurrencySchema }).strict() }).strict();

export const tenantSubmissionContextSchema = tenantConnectionSchema
    .omit({ serviceMode: true, registered: true, submission: true })
    .extend({
        submission: z.object({
            allowed: z.literal(true),
            policy: z.literal("experimental-registration-v1"),
            registrationCheckedAt: z.object({ DOCU: z.number().int().positive(), DOCV: z.number().int().positive() }).strict()
        }).strict(),
        upload: z.object({
            maxBytes: z.number().int().positive(),
            contentTypes: z.array(z.string().min(1)).min(1),
            workerAttachment: z.boolean().optional(),
            inlineMaxRequestBytes: z.number().int().positive().max(64 * 1024).optional(),
            concurrency: uploadConcurrencySchema.optional()
        }).strict()
    }).strict();

export const tenantDeletionEvidenceSchema = tenantConnectionSchema
    .omit({ serviceMode: true, registered: true, submission: true })
    .extend({
        automaticCleanup: z.literal(false),
        restorationStatus: z.literal("unverified"),
        evidence: z.array(z.object({
            submissionId: z.string().uuid(),
            documentId: z.string().regex(/^[a-fA-F0-9]{32}$/),
            documentVersionId: z.string().regex(/^[a-fA-F0-9]{32}$/),
            reason: z.enum(["document", "version"]),
            eventTime: z.object({
                epochSecond: z.number().int().positive(),
                nano: z.number().int().min(0).max(999999999)
            }).strict()
        }).strict()).max(20)
    }).strict();

const healthTimestamp = z.number().int().positive().nullable();
const subscriptionHealthSchema = z.object({
    objCode: z.enum(["DOCU", "DOCV"]),
    eventType: z.literal("DELETE"),
    status: z.enum(["healthy", "stale", "not_configured", "missing", "disabled", "frozen", "mismatch", "unavailable", "unknown"]),
    checkedAt: healthTimestamp,
    lastHealthyAt: healthTimestamp,
    message: z.string().min(1),
    firstObservedAt: healthTimestamp,
    lastObservedAt: healthTimestamp,
    diagnostic: z.object({
        stage: z.enum(["lookup", "list", "verification", "create", "upgrade"]),
        code: z.enum(["SUBSCRIPTION_REQUEST_REJECTED", "SUBSCRIPTION_RESPONSE_INVALID", "SUBSCRIPTION_READ_FAILED",
            "SUBSCRIPTION_OUTCOME_UNKNOWN", "SUBSCRIPTION_SCAN_LIMIT", "SUBSCRIPTION_CONFIGURATION_MISMATCH",
            "SUBSCRIPTION_MISSING", "SUBSCRIPTION_RECOVERY_LIMIT"]),
        httpStatus: z.number().int().min(100).max(599).nullable(),
        reason: z.enum(["http_error", "non_json", "invalid_json", "error_response", "unrecognized_list",
            "inconsistent_pagination", "transport", "verification", "scan_limit"])
    }).strict().optional(),
    repairStatus: z.enum(["idle", "required", "unknown"])
}).strict().refine(value =>
    (value.lastHealthyAt === null || (value.checkedAt !== null && value.lastHealthyAt <= value.checkedAt)) &&
    (value.lastObservedAt === null || (value.firstObservedAt !== null && value.lastObservedAt >= value.firstObservedAt)) &&
    (value.status !== "healthy" || (value.checkedAt !== null && value.lastHealthyAt !== null && value.repairStatus === "idle")),
"Subscription health and observation timestamps must be consistent.");

export const tenantSubscriptionHealthSchema = tenantConnectionSchema
    .omit({ serviceMode: true, registered: true, submission: true })
    .extend({
        monitoringMode: z.literal("authenticated"),
        maxAgeMs: z.number().int().positive().max(2_147_483_647),
        status: z.enum(["healthy", "stale", "not_configured", "attention_required", "unavailable", "unknown"]),
        submissionAllowed: z.boolean(),
        possibleGapSince: healthTimestamp,
        subscriptions: z.array(subscriptionHealthSchema).length(2).refine(value =>
            value[0]?.objCode === "DOCU" && value[1]?.objCode === "DOCV",
        "Both deletion subscription health results are required.")
    }).strict().refine(value =>
        (!value.submissionAllowed || ["healthy", "stale", "unavailable"].includes(value.status)) &&
        (!value.submissionAllowed || value.subscriptions.every(item =>
            ["healthy", "stale", "unavailable"].includes(item.status) && item.repairStatus === "idle")) &&
        (value.status !== "healthy" || value.subscriptions.every(item => item.status === "healthy")),
    "Confirmed subscription failures cannot authorize new submissions.");

export type TenantSubscriptionHealth = z.infer<typeof tenantSubscriptionHealthSchema>;

export const tenantSubscriptionStatusSchema = tenantConnectionSchema
    .omit({ serviceMode: true, registered: true, submission: true })
    .extend({
        isAdmin: z.boolean(),
        submissionAllowed: z.boolean(),
        health: tenantSubscriptionHealthSchema.optional()
    }).strict().refine(value =>
        (!(value.isAdmin && !value.submissionAllowed) || value.health !== undefined) &&
        (!value.health || (
            value.isAdmin &&
            (!value.submissionAllowed || value.health.subscriptions.some(item =>
                !["healthy", "stale"].includes(item.status) || item.repairStatus !== "idle")) &&
            value.health.tenantId === value.tenantId && value.health.connectionId === value.connectionId &&
            value.health.imsOrgId === value.imsOrgId && value.health.workfrontHost === value.workfrontHost &&
            value.health.submissionAllowed === value.submissionAllowed
        )),
    "Only administrators with a configuration or verification problem receive matching diagnostic details.");

export type TenantSubscriptionStatus = z.infer<typeof tenantSubscriptionStatusSchema>;
