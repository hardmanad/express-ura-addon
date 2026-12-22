import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import { DEFAULT_APPROVAL_PROXY_URL, DEFAULT_WORKFRONT_PROXY_URL, validateConnection, type ConnectionSettings } from "../config";
import { authenticatePanel } from "./auth";
import { IntegrationError, requestJson } from "./http";
import { organizationIdSchema, hostSchema, tenantConnectionSchema } from "../contracts/tenancy";

export { tenantConnectionSchema } from "../contracts/tenancy";
export const WORKFRONT_PRODUCTION_SUFFIX = ".my.workfront.adobe.com";

export function workfrontHostFromSubdomain(value: string): string {
    const subdomain = value.trim().toLowerCase();
    if (!/^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(subdomain)) {
        throw new IntegrationError(
            "Enter only your Workfront customer subdomain, such as company, without dots, a URL or a path.",
            "INVALID_WORKFRONT_SUBDOMAIN"
        );
    }
    return subdomain + WORKFRONT_PRODUCTION_SUFFIX;
}

export const tenantSetupReportSchema = z.object({
    verificationOnly: z.literal(true),
    serviceMode: z.literal("multiTenant"),
    organizationId: organizationIdSchema,
    workfrontHost: hostSchema,
    customerId: z.string().regex(/^[a-fA-F0-9]{32}$/),
    workfrontAccess: z.literal("verified"),
    administratorAccess: z.literal("verified"),
    customerBinding: z.literal("verified"),
    connectionActivated: z.literal(false),
    submissionAllowed: z.literal(false),
    deliveryStatus: z.literal("unverified")
}).strict();

export type TenantSetupReport = { requestId: string; data: z.infer<typeof tenantSetupReportSchema> };
export type TenantSetupSession = {
    accessToken: string;
    expiresAt: number;
};

export type TenantConnectionReport = { requestId: string; data: z.infer<typeof tenantConnectionSchema> };
export type TenantUserConnection = { report: TenantConnectionReport; settings: ConnectionSettings };

const subscriptionStatusSchema = z.object({
    objCode: z.enum(["DOCU", "DOCV"]),
    eventType: z.literal("DELETE"),
    registrationStatus: z.literal("registered"),
    checkedAt: z.number().int().positive(),
    deliveryStatus: z.enum(["unverified", "observed"]),
    firstObservedAt: z.number().int().positive().nullable()
}).strict().refine(value =>
    (value.deliveryStatus === "unverified") === (value.firstObservedAt === null),
    "Delivery observation must include an actual observation timestamp."
);
export const tenantSubscriptionReportSchema = z.object({
    serviceMode: z.literal("multiTenant"),
    workfrontHost: hostSchema,
    imsOrgId: organizationIdSchema,
    registrationStatus: z.literal("registered"),
    subscriptions: z.array(subscriptionStatusSchema).length(2).refine(value =>
        value[0]?.objCode === "DOCU" && value[1]?.objCode === "DOCV",
    "Both document and document-version deletion registrations are required."),
    submissionAllowed: z.literal(false)
}).strict();
export type TenantSubscriptionReport = { requestId: string; data: z.infer<typeof tenantSubscriptionReportSchema> };

export async function provisionTenantSubscriptions(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, host: string
): Promise<TenantSubscriptionReport> {
    const canonicalHost = canonicalWorkfrontHost(host);
    const token = await authenticatePanel(oauth);
    try {
        const report = await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
            body: JSON.stringify({ operation: "provisionTenantSubscriptions", host: canonicalHost })
        }, z.object({ requestId: z.string().min(1), data: tenantSubscriptionReportSchema }).strict(), 55_000);
        if (report.data.workfrontHost !== canonicalHost) {
            throw new IntegrationError("The subscription report does not match the requested Workfront instance.", "INVALID_RESPONSE");
        }
        return report;
    } catch (error) {
        if (error instanceof IntegrationError && ["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code)) {
            throw new IntegrationError(
                "Subscription setup could not be confirmed and may have changed Workfront. Use the same setup button to reconcile; do not create subscriptions manually.",
                error.code, true, error.requestId
            );
        }
        throw error;
    }
}

async function authenticateTenantAction(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, host: string,
    operation: "registerTenantConnection" | "connectTenant" | "connectTenantOrganization"
) {
    const canonicalHost = canonicalWorkfrontHost(host);
    const token = await authenticatePanel(oauth);
    const receivedAt = Date.now();
    const report = await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
        body: JSON.stringify({ operation, host: canonicalHost })
    }, z.object({ requestId: z.string().min(1), data: tenantConnectionSchema.extend({
        serviceMode: z.literal("multiTenant")
    }) }).strict(),
    operation === "connectTenantOrganization" ? 150_000 : undefined);
    if (report.data.workfrontHost !== canonicalHost) {
        throw new IntegrationError("The registered connection does not match the supplied Workfront instance.", "INVALID_RESPONSE");
    }
    return { token, receivedAt, report };
}

export async function registerTenantConnection(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, host: string
): Promise<TenantConnectionReport> {
    return (await authenticateTenantAction(oauth, host, "registerTenantConnection")).report;
}

export async function connectRegisteredTenant(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, host: string
): Promise<TenantUserConnection> {
    return connectTenant(oauth, host, "connectTenant");
}

export async function connectTenantOrganization(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, host: string
): Promise<TenantUserConnection> {
    return connectTenant(oauth, host, "connectTenantOrganization");
}

async function connectTenant(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, host: string,
    operation: "connectTenant" | "connectTenantOrganization"
): Promise<TenantUserConnection> {
    const { token, receivedAt, report } = await authenticateTenantAction(oauth, host, operation);
    return {
        report,
        settings: { ...validateConnection({
            workfrontHost: report.data.workfrontHost, imsOrgId: report.data.imsOrgId,
            workfrontProxyUrl: DEFAULT_WORKFRONT_PROXY_URL, proxyUrl: DEFAULT_APPROVAL_PROXY_URL,
            invocationToken: token.access_token, workfrontToken: token.access_token,
            workfrontTokenType: "Bearer", oauthExpiresAt: receivedAt + token.expires_in * 1000
        }), tenantConnection: { tenantId: report.data.tenantId, connectionId: report.data.connectionId } }
    };
}

function canonicalWorkfrontHost(host: string): string {
    const canonicalHost = host.trim().toLowerCase();
    if (!hostSchema.safeParse(canonicalHost).success) {
        throw new IntegrationError("Enter a Workfront hostname, not a URL, port or path.", "INVALID_WORKFRONT_HOST");
    }
    return canonicalHost;
}

export async function beginTenantSetup(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, host: string
): Promise<TenantSetupReport> {
    const canonicalHost = canonicalWorkfrontHost(host);
    const token = await authenticatePanel(oauth);
    const expiresAt = Date.now() + token.expires_in * 1000;
    return checkTenantSetup({ accessToken: token.access_token, expiresAt }, canonicalHost);
}

export async function checkTenantSetup(
    session: TenantSetupSession, host: string
): Promise<TenantSetupReport> {
    if (session.expiresAt <= Date.now()) {
        throw new IntegrationError("This setup sign-in expired. Sign in again before checking.", "IMS_TOKEN_EXPIRED");
    }
    const canonicalHost = canonicalWorkfrontHost(host);
    const report = await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
        method: "POST",
        headers: {
            "Content-Type": "application/json", Authorization: `Bearer ${session.accessToken}`
        },
        body: JSON.stringify({ operation: "checkTenantSetup", host: canonicalHost })
    }, z.object({ requestId: z.string().min(1), data: tenantSetupReportSchema }).strict());
    if (report.data.workfrontHost !== canonicalHost) {
        throw new IntegrationError("The setup report does not match the supplied Workfront instance.", "INVALID_RESPONSE");
    }
    return report;
}
