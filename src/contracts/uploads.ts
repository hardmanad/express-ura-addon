import { z } from "zod";

const id = z.string().min(1);
export const inlineUploadSchema = z.object({
    submissionId: z.string().uuid(),
    uploadId: z.string().uuid(),
    jobId: z.string().uuid(),
    document: z.object({
        ID: z.string().regex(/^[a-fA-F0-9]{32}$/), name: z.string(),
        currentVersionID: z.string().regex(/^[a-fA-F0-9]{32}$/)
    }).strict()
}).strict();
export const preparedUploadSchema = z.object({
    uploadId: id,
    fileName: z.string(),
    sizeBytes: z.number().int().positive(),
    upload: z.object({
        url: z.string().url().refine(value => {
            const url = new URL(value);
            return url.protocol === "https:" && !url.username && !url.password && !url.hash;
        }),
        protocol: z.literal("azure-block-blob-put"),
        method: z.literal("PUT"),
        headers: z.object({
            "Content-Type": z.string().min(1),
            "x-ms-blob-type": z.literal("BlockBlob")
        }).strict(),
        successStatuses: z.tuple([z.literal(201)]),
        expiresAt: z.string().datetime({ offset: true })
    })
});
export const dispatchedUploadSchema = z.object({
    uploadId: id,
    jobId: id,
    state: z.enum(["queued", "uploading", "completed", "failed", "outcomeUnknown"])
});
const jobSchema = dispatchedUploadSchema.extend({
    fileName: z.string(),
    sizeBytes: z.number().int().positive()
});
const failedJobSchema = jobSchema.extend({
    state: z.enum(["failed", "outcomeUnknown"]),
    error: z.object({
        code: id,
        message: z.string(),
        reconciliationRequired: z.boolean()
    })
});
export const uploadStatusSchema = z.union([
    jobSchema.extend({ state: z.enum(["queued", "uploading"]) }),
    jobSchema.extend({
        state: z.literal("completed"), handle: id,
        document: z.object({
            ID: z.string().regex(/^[a-fA-F0-9]{32}$/), name: z.string(),
            currentVersionID: z.string().regex(/^[a-fA-F0-9]{32}$/)
        }).strict().optional()
    }),
    failedJobSchema
]);
export interface UploadReference {
    submissionId: string;
    transferId: string;
    uploadId?: string;
    jobId?: string;
}
