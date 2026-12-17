import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import type { ConnectionSettings } from "../src/config";
import { IntegrationError } from "../src/services/http";
import { onOrganizationDisabled, reportDisabledOrganization } from "../src/services/tenant-access";
import { requestProxy } from "../src/services/proxy";

const settings: ConnectionSettings = {
    workfrontHost: "customer.my.workfront.adobe.com",
    imsOrgId: "1".repeat(24) + "@AdobeOrg", workfrontTokenType: "Bearer",
    workfrontToken: "synthetic", invocationToken: "synthetic",
    workfrontProxyUrl: "https://example.adobeioruntime.net/api/v1/web/addon/workfront-proxy",
    proxyUrl: "https://example.adobeioruntime.net/api/v1/web/addon/approval-proxy",
    tenantConnection: { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" }
};

afterEach(() => { vi.unstubAllGlobals(); });

describe("disabled organization signal", () => {
    it("signals only the specific suspended-connection error for tenant requests and supports unsubscribe", () => {
        const listener = vi.fn();
        const stop = onOrganizationDisabled(listener);
        const disabled = new IntegrationError("Disabled", "TENANT_CONNECTION_SUSPENDED");
        try {
            reportDisabledOrganization(new IntegrationError("Forbidden", "HTTP_403"), settings);
            reportDisabledOrganization(new Error("TENANT_CONNECTION_SUSPENDED"), settings);
            reportDisabledOrganization(disabled, { ...settings, tenantConnection: undefined });
            expect(listener).not.toHaveBeenCalled();
            reportDisabledOrganization(disabled, settings);
            expect(listener).toHaveBeenCalledExactlyOnceWith(settings);
            stop();
            reportDisabledOrganization(disabled, settings);
            expect(listener).toHaveBeenCalledTimes(1);
        } finally { stop(); }
    });

    it("blocks the connected panel even when an ordinary data request first detects suspension, without disguising the error", async () => {
        const listener = vi.fn();
        const stop = onOrganizationDisabled(listener);
        vi.stubGlobal("fetch", vi.fn().mockResolvedValue(new Response(JSON.stringify({
            requestId: "test", error: { code: "TENANT_CONNECTION_SUSPENDED", message: "Disabled" }
        }), { status: 403, headers: { "Content-Type": "application/json" } })));
        try {
            await expect(requestProxy(settings, settings.workfrontProxyUrl,
                { operation: "getTenantSubmissionContext" }, z.object({})))
                .rejects.toMatchObject({ code: "TENANT_CONNECTION_SUSPENDED" });
            expect(listener).toHaveBeenCalledExactlyOnceWith(settings);
        } finally { stop(); }
    });
});
