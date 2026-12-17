import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import { DEFAULT_IMS_ORG_ID, DEFAULT_WORKFRONT_PROXY_URL } from "../config";
import { authenticatePanel } from "./auth";
import { IntegrationError, requestJson } from "./http";

const checkSchema = z.object({
    status: z.enum(["verified", "unverified", "failed", "notChecked"]),
    code: z.string().min(1).max(64).regex(/^[A-Z][A-Z0-9_]*$/),
    message: z.string().min(1).max(512)
}).strict();

export const signInDiagnosticSchema = z.object({
    diagnosticOnly: z.literal(true),
    serviceMode: z.enum(["singleTenant", "multiTenant"]),
    organizationScope: z.enum(["configuredBackend", "tenantMembership"]),
    adobeIdentity: checkSchema,
    organizationAccess: checkSchema,
    workfrontAccess: checkSchema,
    workfrontHost: z.string().min(1).max(253).optional()
}).strict().refine(data =>
    data.organizationScope === (data.serviceMode === "singleTenant" ? "configuredBackend" : "tenantMembership") &&
    (data.adobeIdentity.status === "verified" ||
        (data.organizationAccess.status === "notChecked" && data.workfrontAccess.status === "notChecked")) &&
    (data.organizationAccess.status === "verified" || data.workfrontAccess.status === "notChecked") &&
    (data.workfrontAccess.status === "notChecked" || Boolean(data.workfrontHost)) &&
    (!data.workfrontHost || data.organizationAccess.status === "verified"),
    "Diagnostic checks must respect verified identity, organization authorization and destination prerequisites.");

export type SignInDiagnostic = z.infer<typeof signInDiagnosticSchema>;
export type SignInDiagnosticReport = { requestId: string; data: SignInDiagnostic };

export async function runSignInDiagnostic(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">
): Promise<SignInDiagnosticReport> {
    let token;
    try {
        token = await authenticatePanel(oauth);
    } catch (error) {
        if (!(error instanceof IntegrationError)) throw error;
        throw new IntegrationError(`Adobe panel-only sign-in/token exchange did not complete: ${error.message}`,
            error.code, error.reconciliationRequired, error.requestId);
    }
    try {
        return await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
            method: "POST",
            headers: {
                "Content-Type": "application/json",
                Authorization: `Bearer ${token.access_token}`,
                "x-gw-ims-org-id": DEFAULT_IMS_ORG_ID
            },
            body: JSON.stringify({ operation: "diagnoseSignIn" })
        }, z.object({ requestId: z.string().min(1), data: signInDiagnosticSchema }).strict());
    } catch (error) {
        if (!(error instanceof IntegrationError)) throw error;
        const message = error.code === "UNSUPPORTED_OPERATION"
            ? "Adobe panel-only sign-in completed, but this backend does not support the diagnostic yet. Deploy the updated Workfront proxy action and try again."
            : `Adobe panel-only sign-in completed, but the backend diagnostic could not report its checks: ${error.message}`;
        throw new IntegrationError(message, error.code, error.reconciliationRequired, error.requestId);
    }
}
