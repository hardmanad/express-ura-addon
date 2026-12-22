import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import type { ConnectionSettings } from "../config";
import { tenantSubscriptionHealthSchema, tenantSubscriptionStatusSchema } from "../contracts/tenancy";
import { authenticatePanel } from "./auth";
import { IntegrationError, requestJson } from "./http";
import { assertTenantBinding, requestProxy } from "./proxy";
import { reportDisabledOrganization } from "./tenant-access";

const reportSchema = z.object({
    requestId: z.string().min(1),
    data: tenantSubscriptionHealthSchema
}).strict();

function requireConnection(settings: ConnectionSettings) {
    if (!settings.tenantConnection) {
        throw new IntegrationError("Connect to a registered Workfront instance first.", "TENANT_CONNECTION_REQUIRED");
    }
    return settings.tenantConnection;
}

export async function getSubscriptionStatus(settings: ConnectionSettings, signal?: AbortSignal) {
    requireConnection(settings);
    const report = await requestProxy(settings, settings.workfrontProxyUrl,
        { operation: "getTenantSubscriptionStatus" }, z.object({
            requestId: z.string().min(1), data: tenantSubscriptionStatusSchema
        }).strict(), { workfrontToken: false, signal, timeoutMs: 55_000 });
    assertTenantBinding(settings, report.data);
    return report;
}

export async function recheckSubscriptionHealth(settings: ConnectionSettings) {
    const connection = requireConnection(settings);
    const report = await requestProxy(settings, settings.workfrontProxyUrl, {
        operation: "checkTenantSubscriptionHealth",
        ...(settings.serviceMode === "singleTenant" ? {} : { host: settings.workfrontHost, ...connection })
    }, reportSchema, { workfrontToken: false, timeoutMs: 55_000 });
    assertTenantBinding(settings, report.data);
    return report;
}

export async function checkSubscriptionHealth(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">,
    settings: ConnectionSettings,
    repair = false
) {
    const connection = requireConnection(settings);
    const token = await authenticatePanel(oauth);
    try {
        const report = await requestJson(settings.workfrontProxyUrl, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
            body: JSON.stringify({
                operation: repair ? "repairTenantSubscriptions" : "checkTenantSubscriptionHealth",
                ...(settings.serviceMode === "singleTenant" ? {} : { host: settings.workfrontHost, ...connection })
            })
        }, reportSchema, 55_000);
        assertTenantBinding(settings, report.data);
        return report;
    } catch (error) {
        reportDisabledOrganization(error, settings);
        if (repair && error instanceof IntegrationError &&
            (error.reconciliationRequired || ["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code) || /^HTTP_5/.test(error.code))) {
            throw new IntegrationError(
                "Subscription repair could not be confirmed. Use Check again to reconcile its status before attempting repair again. Do not create replacement subscriptions manually.",
                error.code, true, error.requestId
            );
        }
        throw error;
    }
}
