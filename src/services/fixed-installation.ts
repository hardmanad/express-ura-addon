import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import {
    DEFAULT_APPROVAL_PROXY_URL, DEFAULT_WORKFRONT_PROXY_URL, DEFAULT_WORKFRONT_HOST, DEFAULT_IMS_ORG_ID,
    SERVICE_MODE, validateConnection, type ConnectionSettings
} from "../config";
import { tenantConnectionSchema } from "../contracts/tenancy";
import { authenticatePanel } from "./auth";
import { IntegrationError, requestJson } from "./http";

const fixedConnectionSchema = tenantConnectionSchema.extend({ serviceMode: z.literal("singleTenant") });

export function assertFixedBinding(data: { serviceMode: string; workfrontHost: string; imsOrgId: string }) {
    if (SERVICE_MODE !== "singleTenant" || data.serviceMode !== "singleTenant" ||
        data.workfrontHost !== DEFAULT_WORKFRONT_HOST || data.imsOrgId !== DEFAULT_IMS_ORG_ID) {
        throw new IntegrationError("The backend does not match this self-hosted add-on's mode, host or organization.", "DEPLOYMENT_MISMATCH");
    }
}

export async function connectFixedInstallation(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, setup = false
): Promise<ConnectionSettings> {
    if (SERVICE_MODE !== "singleTenant") {
        throw new IntegrationError("Fixed installation sign-in is unavailable in this deployment.", "DEPLOYMENT_MISMATCH");
    }
    const token = await authenticatePanel(oauth);
    const receivedAt = Date.now();
    const { data } = await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
        body: JSON.stringify({ operation: setup ? "setupFixed" : "connectFixed" })
    }, z.object({ requestId: z.string().min(1), data: fixedConnectionSchema }).strict(), setup ? 150_000 : undefined);
    assertFixedBinding(data);
    return {
        ...validateConnection({
            serviceMode: "singleTenant", workfrontHost: data.workfrontHost, imsOrgId: data.imsOrgId,
            workfrontProxyUrl: DEFAULT_WORKFRONT_PROXY_URL, proxyUrl: DEFAULT_APPROVAL_PROXY_URL,
            workfrontToken: token.access_token, invocationToken: token.access_token,
            workfrontTokenType: "Bearer", oauthExpiresAt: receivedAt + token.expires_in * 1000
        }),
        tenantConnection: { tenantId: data.tenantId, connectionId: data.connectionId }
    };
}

export const fixedCleanupSchema = z.object({
    serviceMode: z.literal("singleTenant"), workfrontHost: z.string(), imsOrgId: z.string(),
    jobId: z.string().uuid().nullable(),
    phase: z.enum(["idle", "draining", "removing", "completed"]),
    blockers: z.array(z.string().min(1).max(128)).max(64),
    subscriptionsRemoved: z.boolean()
}).strict().refine(value =>
    (value.phase === "completed") === value.subscriptionsRemoved &&
    (value.phase === "idle" ? value.jobId === null : value.jobId !== null) &&
    (!value.subscriptionsRemoved || value.blockers.length === 0),
"Cleanup completion must confirm the original job and subscription absence.");
export type FixedCleanup = z.infer<typeof fixedCleanupSchema>;

export async function manageFixedCleanup(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">,
    action: { operation: "getFixedCleanup" } | { operation: "startFixedCleanup"; idempotencyKey: string } |
        { operation: "continueFixedCleanup"; jobId: string }
): Promise<FixedCleanup> {
    if (SERVICE_MODE !== "singleTenant") {
        throw new IntegrationError("Self-hosted cleanup is unavailable in this deployment.", "DEPLOYMENT_MISMATCH");
    }
    const token = await authenticatePanel(oauth);
    const { data } = await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
        body: JSON.stringify(action)
    }, z.object({ requestId: z.string().min(1), data: fixedCleanupSchema }).strict(), 120_000);
    assertFixedBinding(data);
    if (action.operation === "continueFixedCleanup" && data.jobId !== action.jobId) {
        throw new IntegrationError("Cleanup returned a different job. Check the installation status before continuing.", "INVALID_RESPONSE", true);
    }
    return data;
}
