import { z } from "zod";
import type { ConnectionSettings } from "../config";
import {
    approvalContextSchema, approvalTemplateSchema, createdApprovalSchema, templateSummarySchema,
    type CreateApprovalRequest
} from "../contracts/approvals";
import { IntegrationError } from "./http";
import { requestProxy } from "./proxy";

export class ApprovalProxyClient {
    constructor(private readonly settings: ConnectionSettings) {}

    private async call<T>(body: object, schema: z.ZodType<T>): Promise<T> {
        const response = await requestProxy(this.settings, this.settings.proxyUrl, body,
            z.object({ requestId: z.string(), data: schema }));
        return response.data;
    }

    listTemplates() {
        return this.call({ operation: "listTemplates" }, z.object({
            templates: z.array(templateSummarySchema)
        })).then(data => data.templates);
    }

    async getTemplate(templateId: string) {
        const { template } = await this.call({ operation: "getTemplate", templateId }, z.object({
            template: approvalTemplateSchema
        }));
        if (template.templateId !== templateId) {
            throw new IntegrationError("The proxy returned a different approval template.", "INVALID_RESPONSE");
        }
        return template;
    }

    async getApproval(documentVersionId: string) {
        const context = await this.call({ operation: "getApproval", documentVersionId }, approvalContextSchema);
        if (context.documentVersionId !== documentVersionId ||
            context.approvalExists !== Boolean(context.approvalGuid)) {
            throw new IntegrationError("The proxy returned inconsistent approval details.", "INVALID_RESPONSE");
        }
        return context;
    }

    async createApproval(request: CreateApprovalRequest) {
        try {
            const approval = await this.call(request, createdApprovalSchema);
            if (approval.documentVersionId !== request.documentVersionId ||
                approval.submissionId !== request.submissionId || approval.templateId !== request.templateId) {
                throw new IntegrationError("The proxy returned an approval for a different submission.", "INVALID_RESPONSE");
            }
            return approval;
        } catch (error) {
            if (error instanceof IntegrationError &&
                (["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code) || /^HTTP_5/.test(error.code))) {
                throw new IntegrationError(
                    "Approval creation could not be confirmed. Check its status before submitting again.",
                    "APPROVAL_OUTCOME_UNKNOWN",
                    true,
                    error.requestId
                );
            }
            throw error;
        }
    }
}
