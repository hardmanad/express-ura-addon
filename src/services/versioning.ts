import { z } from "zod";
import type { ConnectionSettings } from "../config";
import {
    submissionGroupSchema, versionContextSchema, type SubmissionGroup
} from "../contracts/versioning";
import { IntegrationError } from "./http";
import { assertTenantBinding, requestProxy } from "./proxy";

export const attachedVersionSchema = z.object({
    ID: z.string().min(1), currentVersionID: z.string().min(1), name: z.string()
});
export class VersioningClient {
    constructor(private readonly settings: ConnectionSettings) {}

    private async call<T>(body: object, schema: z.ZodType<T>) {
        if (this.settings.tenantConnection) {
            const response = await requestProxy(this.settings, this.settings.workfrontProxyUrl,
                { ...body, tokenType: this.settings.workfrontTokenType }, z.object({
                    requestId: z.string(), data: z.object({
                        tenantId: z.string(), connectionId: z.string(), imsOrgId: z.string(), workfrontHost: z.string(), result: schema
                    }).strict()
                }), { timeoutMs: 60_000 });
            assertTenantBinding(this.settings, response.data);
            return response.data.result;
        }
        const response = await requestProxy(this.settings, this.settings.workfrontProxyUrl,
            { ...body, tokenType: this.settings.workfrontTokenType },
            z.object({ requestId: z.string(), data: schema }), { timeoutMs: 60_000 });
        return response.data;
    }

    async context(documentId: string) {
        const value = await this.call({ operation: "getVersionContext", documentId }, versionContextSchema);
        if (value.documentId !== documentId) throw new IntegrationError("A different Workfront document was returned.", "INVALID_RESPONSE");
        return value;
    }

    async recall(context: z.infer<typeof versionContextSchema>, operationId: string) {
        let value;
        try {
            value = await this.call({
                operation: "recallApproval", documentId: context.documentId,
                expectedVersionId: context.documentVersionId, approvalGuid: context.approvalGuid, operationId
            }, z.object({ recalled: z.literal(true), documentId: z.string(), documentVersionId: z.string() }));
        } catch (error) {
            if (error instanceof IntegrationError && (error.reconciliationRequired ||
                ["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code) || /^HTTP_5/.test(error.code))) {
                throw new IntegrationError("Recall could not be confirmed. Refresh status before another change.",
                    "RECALL_OUTCOME_UNKNOWN", true, error.requestId);
            }
            throw error;
        }
        if (value.documentId !== context.documentId || value.documentVersionId !== context.documentVersionId) {
            throw new IntegrationError("Recall confirmation did not match the approval.", "INVALID_RESPONSE", true);
        }
        return value;
    }

    async getGroup(groupId: string) {
        const group = await this.call({ operation: "getSubmissionGroup", groupId }, submissionGroupSchema);
        if (group.id !== groupId) throw new IntegrationError("A different submission group was returned.", "INVALID_RESPONSE");
        return group;
    }

    async saveGroup(group: SubmissionGroup) {
        const value = await this.call({
            operation: "saveSubmissionGroup", groupId: group.id, expectedRevision: group.revision, group
        }, submissionGroupSchema);
        if (value.id !== group.id || value.revision !== group.revision + 1) {
            throw new IntegrationError("Submission progress could not be confirmed.", "INVALID_RESPONSE", true);
        }
        return value;
    }

    attach(input: {
        operationId: string; submissionId: string; projectId: string; fileName: string; uploadId: string; jobId: string;
        documentId?: string; expectedVersionId?: string;
    }) {
        return this.call({ operation: "attachVersion", ...input }, attachedVersionSchema);
    }

    operation(operationId: string) {
        return this.call({ operation: "getVersionOperation", operationId }, z.object({
            state: z.enum(["writing", "confirmed", "completed", "rejected"]),
            result: z.union([attachedVersionSchema, z.object({
                recalled: z.literal(true), documentId: z.string(), documentVersionId: z.string()
            })]).optional()
        }));
    }
}

