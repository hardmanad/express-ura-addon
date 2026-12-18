import { createHash } from "node:crypto";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { AuthorizationStatus } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import {
    DEFAULT_APPROVAL_PROXY_URL, DEFAULT_IMS_ORG_ID, DEFAULT_OAUTH_EXCHANGE_URL, DEFAULT_WORKFRONT_PROXY_URL, OAUTH_CLIENT_ID
} from "../src/config";
import { connectToWorkfront } from "../src/services/auth";
import { requestProxy } from "../src/services/proxy";
import { runSignInDiagnostic, type SignInDiagnostic } from "../src/services/diagnostics";
import {
    beginTenantSetup, checkTenantSetup, registerTenantConnection, connectRegisteredTenant, connectTenantOrganization,
    workfrontHostFromSubdomain, provisionTenantSubscriptions, type TenantSetupSession
} from "../src/services/tenant-setup";
import { WorkfrontClient } from "../src/services/workfront";
import { ApprovalProxyClient } from "../src/services/approval-proxy";
import { getSubscriptionStatus, recheckSubscriptionHealth, checkSubscriptionHealth } from "../src/services/subscription-health";
import type { TenantSubscriptionHealth, TenantSubscriptionStatus } from "../src/contracts/tenancy";
import type { ConnectionSettings } from "../src/config";

vi.mock("https://express.adobe.com/static/add-on-sdk/sdk.js", () => ({
    AuthorizationStatus: { SUCCESS: "SUCCESS", POPUP_CLOSED: "POPUP_CLOSED", POPUP_BLOCKED: "POPUP_BLOCKED" }
}));

const redirects = [
    "https://express.adobe.com/static/oauth-redirect.html",
    "https://new.express.adobe.com/static/oauth-redirect.html"
];
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" }
});
const token = { access_token: "synthetic-oauth-token", token_type: "bearer", expires_in: 3600 };
const exchanged = (data: unknown = token) => json({ requestId: "exchange", data });
const api = () => json({ requestId: "read", delivery: "inline", upstreamStatus: 200, data: [] });
const templates = () => json({ requestId: "read", data: { templates: [] } });
function oauth(redirectUri = redirects[0]!) {
    return { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>().mockResolvedValue({
        id: "authorization", code: "one-time-code", redirectUri,
        result: { status: AuthorizationStatus.SUCCESS, description: "" }
    }) };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const diagnosticData: SignInDiagnostic = {
    diagnosticOnly: true, serviceMode: "multiTenant", organizationScope: "tenantMembership",
    adobeIdentity: { status: "verified", code: "ADOBE_IDENTITY_VERIFIED", message: "Adobe identity verified." },
    organizationAccess: { status: "unverified", code: "TENANT_SERVICES_UNAVAILABLE", message: "Membership verification unavailable." },
    workfrontAccess: { status: "notChecked", code: "CHECK_NOT_ATTEMPTED", message: "No Workfront request made." }
};

describe("tenant subscription health authorization", () => {
    const settings: ConnectionSettings = {
        workfrontHost: "customer.my.workfront.com", imsOrgId: "000000000000000000000002@AdobeOrg",
        workfrontProxyUrl: DEFAULT_WORKFRONT_PROXY_URL, proxyUrl: DEFAULT_APPROVAL_PROXY_URL,
        invocationToken: "synthetic-regular-user", workfrontToken: "synthetic-regular-user", workfrontTokenType: "Bearer",
        tenantConnection: { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" }
    };
    const health = (): TenantSubscriptionHealth => {
        const checkedAt = Date.now();
        return {
        ...settings.tenantConnection!, workfrontHost: settings.workfrontHost, imsOrgId: settings.imsOrgId,
        monitoringMode: "authenticated", maxAgeMs: 86400000, status: "healthy",
        submissionAllowed: true, possibleGapSince: null,
        subscriptions: (["DOCU", "DOCV"] as const).map(objCode => ({
            objCode, eventType: "DELETE", status: "healthy", checkedAt, lastHealthyAt: checkedAt,
            message: "Configuration verified.", firstObservedAt: null, lastObservedAt: null, repairStatus: "idle"
        }))
        };
    };
    const response = (data = health()) => json({ requestId: "health-request", data });
    const status = (isAdmin = false, submissionAllowed = true): TenantSubscriptionStatus => ({
        ...settings.tenantConnection!, workfrontHost: settings.workfrontHost, imsOrgId: settings.imsOrgId,
        isAdmin, submissionAllowed
    });

    it("silently checks compact role-aware configuration status using the current grant and no new sign-in", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(json({ requestId: "status", data: status() }));
        vi.stubGlobal("fetch", fetch);
        const report = await getSubscriptionStatus(settings);
        expect(report.data.submissionAllowed).toBe(true);
        expect(report.data).not.toHaveProperty("health");
        expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ operation: "getTenantSubscriptionStatus" });
        expect(fetch.mock.calls[0]![1].headers.Authorization).toBe("Bearer synthetic-regular-user");
        expect(fetch.mock.calls[0]![1].headers).not.toHaveProperty("X-Workfront-Access-Token");
        expect(fetch).toHaveBeenCalledTimes(1);
        fetch.mockResolvedValueOnce(json({ requestId: "admin-status", data: status(true) }));
        expect((await getSubscriptionStatus(settings)).data).toEqual(status(true));
    });

    it("uses a separate fresh ephemeral administrator grant and binds checks and repair to the selected connection", async () => {
        const sdk = oauth();
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        for (const repair of [false, true]) {
            fetch.mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(response());
            const result = await checkSubscriptionHealth(sdk, settings, repair);
            expect(result.data.status).toBe("healthy");
            const request = fetch.mock.calls.at(-1)!;
            expect(JSON.parse(request[1].body)).toEqual({
                operation: repair ? "repairTenantSubscriptions" : "checkTenantSubscriptionHealth",
                host: settings.workfrontHost, ...settings.tenantConnection
            });
            expect(request[1].headers).toEqual({
                "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}`
            });
        }
        expect(sdk.authorize).toHaveBeenCalledTimes(2);
        expect(sdk.authorize.mock.calls.every(call => !call[0].scope.includes("offline_access"))).toBe(true);
        expect(JSON.stringify(settings)).not.toContain(token.access_token);
    });

    it("accepts administrator-only inconclusive health without revoking ordinary-user admission", async () => {
        const detail = health();
        detail.status = "unavailable";
        detail.subscriptions[1] = {
            ...detail.subscriptions[1]!, status: "unavailable",
            diagnostic: { stage: "list", code: "SUBSCRIPTION_RESPONSE_INVALID", httpStatus: 200, reason: "unrecognized_list" }
        };
        const report = { ...status(true), health: detail };
        vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ requestId: "verification", data: report })));
        expect((await getSubscriptionStatus(settings)).data).toEqual(report);
        for (const diagnostic of [
            { ...detail.subscriptions[1].diagnostic, reason: "private-provider-message" },
            { ...detail.subscriptions[1].diagnostic, sessionID: "private" },
            { ...detail.subscriptions[1].diagnostic, httpStatus: 999 }
        ]) {
            vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ requestId: "invalid-diagnostic", data: {
                ...report, health: { ...detail, subscriptions: [detail.subscriptions[0], { ...detail.subscriptions[1], diagnostic }] }
            } })));
            await expect(getSubscriptionStatus(settings)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
        vi.stubGlobal("fetch", vi.fn().mockResolvedValueOnce(json({ requestId: "ordinary", data: { ...report, isAdmin: false } })));
        await expect(getSubscriptionStatus(settings)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("explicitly rechecks with the current administrator grant rather than reopening sign-in or repeating a cached status read", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(response());
        vi.stubGlobal("fetch", fetch);
        expect((await recheckSubscriptionHealth(settings)).data.status).toBe("healthy");
        expect(fetch).toHaveBeenCalledOnce();
        const request = fetch.mock.calls[0]![1];
        expect(JSON.parse(request.body)).toEqual({
            operation: "checkTenantSubscriptionHealth", host: settings.workfrontHost, ...settings.tenantConnection
        });
        expect(request.headers.Authorization).toBe("Bearer synthetic-regular-user");
        expect(request.headers).not.toHaveProperty("X-Workfront-Access-Token");
        expect(request.credentials).toBe("omit");
    });

    it("rejects foreign bindings and detailed health leaked to ordinary or healthy users", async () => {
        const base = status();
        const badHealth = { ...health(), submissionAllowed: false, status: "attention_required" as const };
        for (const changes of [
            { tenantId: "tenant-other-aaaaaaaa" }, { connectionId: "connection-other-aaaaaaaa" },
            { imsOrgId: "000000000000000000000003@AdobeOrg" }, { workfrontHost: "other.my.workfront.com" },
            { isAdmin: "true" }, { sessionID: "private" }, { health: health() },
            { isAdmin: true, health: health() },
            { isAdmin: true, submissionAllowed: false },
            { isAdmin: true, submissionAllowed: false, health: { ...badHealth, connectionId: "connection-other-aaaaaaaa" } }
        ]) {
            const fetch = vi.fn().mockResolvedValueOnce(json({ requestId: "bad-status", data: { ...base, ...changes } }));
            vi.stubGlobal("fetch", fetch);
            await expect(getSubscriptionStatus(settings)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
            expect(fetch).toHaveBeenCalledTimes(1);
        }
        const valid = { ...status(true, false), health: badHealth };
        const fetch = vi.fn().mockResolvedValueOnce(json({ requestId: "problem-status", data: valid }));
        vi.stubGlobal("fetch", fetch);
        expect((await getSubscriptionStatus(settings)).data).toEqual(valid);
    });

    it("rejects malformed or contradictory repair health and foreign administrator responses as uncertain writes", async () => {
        const base = health();
        for (const changes of [
            { tenantId: "tenant-other-aaaaaaaa" }, { connectionId: "connection-other-aaaaaaaa" },
            { imsOrgId: "000000000000000000000003@AdobeOrg" }, { workfrontHost: "other.my.workfront.com" },
            { subscriptions: [base.subscriptions[0], base.subscriptions[0]] },
            { subscriptions: base.subscriptions.slice(0, 1) }, { sessionID: "private" },
            { status: "unknown", submissionAllowed: true },
            { status: "stale", subscriptions: base.subscriptions.map(item => ({ ...item, status: "missing" })) },
            { subscriptions: base.subscriptions.map(item => ({ ...item, lastObservedAt: Date.now() })) }
        ]) {
            const fetch = vi.fn().mockResolvedValueOnce(exchanged())
                .mockResolvedValueOnce(json({ requestId: "bad-health", data: { ...base, ...changes } }));
            vi.stubGlobal("fetch", fetch);
            await expect(checkSubscriptionHealth(oauth(), settings, true))
                .rejects.toMatchObject({ code: "INVALID_RESPONSE", reconciliationRequired: true });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
        for (const repair of [false, true]) {
            const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(response({
                ...health(), connectionId: "connection-other-aaaaaaaa"
            }));
            vi.stubGlobal("fetch", fetch);
            await expect(checkSubscriptionHealth(oauth(), settings, repair)).rejects.toMatchObject({
                code: "INVALID_RESPONSE", reconciliationRequired: repair
            });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
    });

    it("does not replay unknown repairs or request administrator sign-in without a registered connection", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockRejectedValueOnce(new TypeError("Lost acknowledgement"));
        vi.stubGlobal("fetch", fetch);
        await expect(checkSubscriptionHealth(oauth(), settings, true)).rejects.toMatchObject({
            code: "NETWORK_ERROR", reconciliationRequired: true
        });
        expect(fetch).toHaveBeenCalledTimes(2);
        const sdk = oauth();
        const unbound = { ...settings, tenantConnection: undefined };
        await expect(checkSubscriptionHealth(sdk, unbound, true)).rejects.toMatchObject({ code: "TENANT_CONNECTION_REQUIRED" });
        expect(sdk.authorize).not.toHaveBeenCalled();
        expect(fetch).toHaveBeenCalledTimes(2);
    });
});

describe("read-only multi-tenant setup", () => {
    it("builds production Workfront hostnames from a single normalized DNS label", () => {
        expect(workfrontHostFromSubdomain(" Company-1 ")).toBe("company-1.my.workfront.adobe.com");
        expect(workfrontHostFromSubdomain("a")).toBe("a.my.workfront.adobe.com");
        expect(workfrontHostFromSubdomain("a".repeat(63))).toBe(`${"a".repeat(63)}.my.workfront.adobe.com`);
        for (const value of [
            "", " ", "company.my.workfront.adobe.com", "https://company", "company/path", "company:443",
            "other.company", "-company", "company-", "company_name", "com pany", "a".repeat(64)
        ]) {
            expect(() => workfrontHostFromSubdomain(value)).toThrowError(
                expect.objectContaining({ code: "INVALID_WORKFRONT_SUBDOMAIN" })
            );
        }
    });
    const organizationId = "000000000000000000000002@AdobeOrg";
    const host = "customer.my.workfront.com";
    const session = (): TenantSetupSession => ({
        accessToken: token.access_token, expiresAt: Date.now() + 3600_000
    });
    const report = () => ({
        requestId: "setup-request",
        data: {
            verificationOnly: true, serviceMode: "multiTenant", organizationId, workfrontHost: host,
            customerId: "a".repeat(32), workfrontAccess: "verified", administratorAccess: "verified", customerBinding: "verified",
            connectionActivated: false, submissionAllowed: false, deliveryStatus: "unverified"
        }
    });
    it("checks a supplied hostname through fresh SPA sign-in without organization discovery or remembered sessions", async () => {
        const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
        vi.stubGlobal("localStorage", storage);
        const sdk = oauth();
        const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json(report()));
        vi.stubGlobal("fetch", fetch);
        const result = await beginTenantSetup(sdk, host);
        expect(result.data.organizationId).toBe(organizationId);
        expect(JSON.stringify(result)).not.toContain(token.access_token);
        expect(sdk.authorize.mock.calls[0]![0].scope.split(" ")).not.toContain("offline_access");
        expect(sdk.authorize.mock.calls[0]![0].scope.split(" ")).not.toContain("read_organizations");
        expect(sdk.authorize.mock.calls[0]![0].scope.split(" ")).not.toContain("read_pc.workfront");
        expect(fetch.mock.calls.map(call => call[0])).toEqual([DEFAULT_OAUTH_EXCHANGE_URL, DEFAULT_WORKFRONT_PROXY_URL]);
        expect(fetch.mock.calls[1]![1].headers).toEqual({
            "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}`
        });
        expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ operation: "checkTenantSetup", host });
        expect(storage.getItem).not.toHaveBeenCalled();
        expect(storage.setItem).not.toHaveBeenCalled();
        expect(storage.removeItem).not.toHaveBeenCalled();
    });
    it("checks a canonical Workfront host without supplying an organization or customer identity", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(json(report()));
        vi.stubGlobal("fetch", fetch);
        const result = await checkTenantSetup(session(), ` ${host.toUpperCase()} `);
        expect(result.data.connectionActivated).toBe(false);
        expect(result.data.submissionAllowed).toBe(false);
        expect(JSON.stringify(result)).not.toContain(token.access_token);
        expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ operation: "checkTenantSetup", host });
        expect(fetch.mock.calls[0]![1].headers).toEqual({
            "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}`
        });
    });
    it("rejects expired sign-in and unsafe destinations before network access or opening sign-in", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        await expect(checkTenantSetup({ ...session(), expiresAt: Date.now() }, host))
            .rejects.toMatchObject({ code: "IMS_TOKEN_EXPIRED" });
        const sdk = oauth();
        for (const value of ["localhost", `https://${host}`, `${host}:443`, `${host}.attacker.example`]) {
            await expect(checkTenantSetup(session(), value))
                .rejects.toMatchObject({ code: "INVALID_WORKFRONT_HOST" });
            await expect(beginTenantSetup(sdk, value)).rejects.toMatchObject({ code: "INVALID_WORKFRONT_HOST" });
        }
        expect(fetch).not.toHaveBeenCalled();
        expect(sdk.authorize).not.toHaveBeenCalled();
    });
    it("rejects activated, malformed, inconsistent and sensitive reports rather than claiming readiness", async () => {
        for (const changes of [
            { connectionActivated: true }, { submissionAllowed: true }, { customerBinding: "unverified" },
            { organizationId: "invalid" }, { customerId: "invalid" }, { workfrontAccess: "unverified" },
            { workfrontHost: "other.my.workfront.com" }, { access_token: token.access_token }
        ]) {
            const fetch = vi.fn().mockResolvedValueOnce(json({ ...report(), data: { ...report().data, ...changes } }));
            vi.stubGlobal("fetch", fetch);
            await expect(checkTenantSetup(session(), host)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
            expect(fetch).toHaveBeenCalledTimes(1);
        }
    });
    it("surfaces profile and Workfront authorization denials without retrying or adding scopes", async () => {
        for (const code of ["MULTITENANT_MODE_REQUIRED", "WORKFRONT_PERMISSION_DENIED"]) {
            const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json({
                requestId: "blocked", error: { code, message: "Setup cannot proceed." }
            }, 409));
            vi.stubGlobal("fetch", fetch);
            await expect(beginTenantSetup(oauth(), host)).rejects.toMatchObject({ code, requestId: "blocked" });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
    });
});

describe("registered tenant onboarding", () => {
    const host = "customer.my.workfront.com";
    const org = "000000000000000000000002@AdobeOrg";
    const descriptor = () => ({
        serviceMode: "multiTenant", registered: true,
        tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa",
        imsOrgId: org, workfrontHost: host,
        submission: {
            allowed: false, code: "TENANT_SUBMISSION_NOT_READY",
            message: "Submissions require provisioning.", deliveryStatus: "unverified"
        }
    });

    describe("tenant subscription provisioning", () => {
        const host = "customer.my.workfront.adobe.com";
        const report = () => ({
            requestId: "subscription-request",
            data: {
                serviceMode: "multiTenant", workfrontHost: host, imsOrgId: "000000000000000000000002@AdobeOrg",
                registrationStatus: "registered", submissionAllowed: false,
                subscriptions: ["DOCU", "DOCV"].map(objCode => ({
                    objCode, eventType: "DELETE", registrationStatus: "registered", checkedAt: Date.now(),
                    deliveryStatus: "unverified", firstObservedAt: null
                }))
            }
        });
        it("uses explicit fresh sign-in and only the candidate hostname, without persisting grants or requesting new scopes", async () => {
            const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
            vi.stubGlobal("localStorage", storage);
            const sdk = oauth();
            const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json(report()));
            vi.stubGlobal("fetch", fetch);
            const result = await provisionTenantSubscriptions(sdk, host);
            expect(result.data.submissionAllowed).toBe(false);
            expect(result.data.subscriptions.map(item => item.deliveryStatus)).toEqual(["unverified", "unverified"]);
            expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ operation: "provisionTenantSubscriptions", host });
            expect(fetch.mock.calls[1]![1].headers).toEqual({
                "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}`
            });
            expect(sdk.authorize).toHaveBeenCalledTimes(1);
            expect(sdk.authorize.mock.calls[0]![0].scope).not.toContain("offline_access");
            expect(storage.getItem).not.toHaveBeenCalled();
            expect(storage.setItem).not.toHaveBeenCalled();
            expect(storage.removeItem).not.toHaveBeenCalled();
            expect(JSON.stringify(result)).not.toContain(token.access_token);
        });
        it("rejects partial, duplicate, inconsistent, secret-bearing or submission-enabled success reports as uncertain writes", async () => {
            const base = report().data;
            for (const changes of [
                { subscriptions: base.subscriptions.slice(0, 1) },
                { subscriptions: [base.subscriptions[0], base.subscriptions[0]] },
                { subscriptions: base.subscriptions.map(item => ({ ...item, deliveryStatus: "observed" })) },
                { workfrontHost: "other.my.workfront.adobe.com" },
                { sessionID: "private" }, { submissionAllowed: true }
            ]) {
                const fetch = vi.fn().mockResolvedValueOnce(exchanged())
                    .mockResolvedValueOnce(json({ ...report(), data: { ...base, ...changes } }));
                vi.stubGlobal("fetch", fetch);
                await expect(provisionTenantSubscriptions(oauth(), host)).rejects.toMatchObject({
                    code: "INVALID_RESPONSE", reconciliationRequired: true
                });
                expect(fetch).toHaveBeenCalledTimes(2);
            }
        });
        it("accepts per-subscription actual delivery without promoting its sibling and never retries unknown outcomes", async () => {
            const response = report();
            const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json({
                ...response, data: { ...response.data, subscriptions: response.data.subscriptions.map((item, index) => index
                    ? item : { ...item, deliveryStatus: "observed", firstObservedAt: Date.now() }) }
            }));
            vi.stubGlobal("fetch", fetch);
            expect((await provisionTenantSubscriptions(oauth(), host)).data.subscriptions.map(item => item.deliveryStatus))
                .toEqual(["observed", "unverified"]);
            const failed = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json({
                requestId: "unknown", error: { code: "SUBSCRIPTION_OUTCOME_UNKNOWN", message: "Recheck the same connection.", reconciliationRequired: true }
            }, 409));
            vi.stubGlobal("fetch", failed);
            await expect(provisionTenantSubscriptions(oauth(), host)).rejects.toMatchObject({
                code: "SUBSCRIPTION_OUTCOME_UNKNOWN", reconciliationRequired: true
            });
            expect(failed).toHaveBeenCalledTimes(2);
        });
    });
    it("registers only on explicit fresh sign-in and never submits browser-selected tenant IDs or remembers tokens", async () => {
        const storage = { getItem: vi.fn(), setItem: vi.fn(), removeItem: vi.fn() };
        vi.stubGlobal("localStorage", storage);
        const sdk = oauth();
        const fetch = vi.fn().mockResolvedValueOnce(exchanged())
            .mockResolvedValueOnce(json({ requestId: "registration", data: descriptor() }));
        vi.stubGlobal("fetch", fetch);
        const report = await registerTenantConnection(sdk, ` ${host.toUpperCase()} `);
        expect(report.data.registered).toBe(true);
        expect(report.data.submission.allowed).toBe(false);
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ operation: "registerTenantConnection", host });
        expect(fetch.mock.calls[1]![1].headers).toEqual({
            "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}`
        });
        expect(JSON.stringify(report)).not.toContain(token.access_token);
        expect(storage.getItem).not.toHaveBeenCalled();
        expect(storage.setItem).not.toHaveBeenCalled();
        expect(storage.removeItem).not.toHaveBeenCalled();
    });
    it("connects an organization for this panel using one fresh OAuth and one combined setup request", async () => {
        const sdk = oauth();
        const fetch = vi.fn().mockResolvedValueOnce(exchanged())
            .mockResolvedValueOnce(json({ requestId: "setup", data: descriptor() }));
        vi.stubGlobal("fetch", fetch);
        const result = await connectTenantOrganization(sdk, host);
        expect(sdk.authorize).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ operation: "connectTenantOrganization", host });
        expect(result.settings.workfrontHost).toBe(host);
        expect(result.settings.imsOrgId).toBe(org);
        expect(result.settings.oauthSessionId).toBeUndefined();
        expect(result.settings.invocationToken).toBe(token.access_token);
    });
    it("uses the individual grant and resolved organization for registered-instance project searches", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(exchanged())
            .mockResolvedValueOnce(json({ requestId: "connect", data: descriptor() }))
            .mockResolvedValueOnce(json({ requestId: "search", data: [{ ID: "project", name: "Design" }] }));
        vi.stubGlobal("fetch", fetch);
        const result = await connectRegisteredTenant(oauth(), host);
        expect(result.settings.imsOrgId).toBe(org);
        expect(result.settings.workfrontHost).toBe(host);
        expect(result.settings.invocationToken).toBe(token.access_token);
        expect(result.settings.workfrontToken).toBe(token.access_token);
        expect(result.settings.oauthSessionId).toBeUndefined();
        expect(result.settings.tenantConnection).toEqual({
            tenantId: descriptor().tenantId, connectionId: descriptor().connectionId
        });
        expect(result.settings.oauthExpiresAt).toBeGreaterThan(Date.now());
        expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ operation: "connectTenant", host });
        expect(await new WorkfrontClient(result.settings).searchProjects("Design")).toEqual([{ ID: "project", name: "Design" }]);
        expect(fetch.mock.calls[2]![1].headers).toMatchObject({
            Authorization: `Bearer ${token.access_token}`, "x-gw-ims-org-id": org,
            "X-Workfront-Access-Token": token.access_token
        });
    });
    it("reuses the existing approval client with the registered individual's grant for template listing and selection", async () => {
        const template = { templateId: "template-1", name: "Design approval", stages: [] };
        const sdk = oauth();
        const fetch = vi.fn().mockResolvedValueOnce(exchanged())
            .mockResolvedValueOnce(json({ requestId: "connect", data: descriptor() }))
            .mockResolvedValueOnce(json({ requestId: "list", data: { templates: [{
                templateId: template.templateId, name: template.name
            }] } }))
            .mockResolvedValueOnce(json({ requestId: "template", data: { template } }));
        vi.stubGlobal("fetch", fetch);
        const { settings } = await connectRegisteredTenant(sdk, host);
        const client = new ApprovalProxyClient(settings);
        const available = await client.listTemplates();
        expect(available).toEqual([{ templateId: template.templateId, name: template.name }]);
        expect(await client.getTemplate(available[0]!.templateId)).toEqual(template);
        expect(sdk.authorize).toHaveBeenCalledTimes(1);
        const calls = fetch.mock.calls.slice(2);
        expect(calls.map(call => call[0])).toEqual([DEFAULT_APPROVAL_PROXY_URL, DEFAULT_APPROVAL_PROXY_URL]);
        expect(calls.map(call => JSON.parse(call[1].body))).toEqual([
            { operation: "listTemplates" }, { operation: "getTemplate", templateId: template.templateId }
        ]);
        for (const call of calls) expect(call[1].headers).toEqual({
            "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}`,
            "x-gw-ims-org-id": org, "X-Workfront-Access-Token": token.access_token
        });
    });
    it("rejects cross-host, malformed or submission-enabled registration reports", async () => {
        for (const changes of [
            { workfrontHost: "other.my.workfront.com" }, { imsOrgId: "invalid" }, { connectionId: "" },
            { submission: { ...descriptor().submission, allowed: true } }, { access_token: token.access_token }
        ]) {
            const fetch = vi.fn().mockResolvedValueOnce(exchanged())
                .mockResolvedValueOnce(json({ requestId: "connect", data: { ...descriptor(), ...changes } }));
            vi.stubGlobal("fetch", fetch);
            await expect(connectRegisteredTenant(oauth(), host)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
    });
    it("does not retry uncertain registration writes or fall back on denied user access", async () => {
        for (const action of [registerTenantConnection, connectRegisteredTenant]) {
            const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json({
                requestId: "failed", error: {
                    code: "TENANT_REGISTRY_UNAVAILABLE", message: "Reconcile the same connection.",
                    reconciliationRequired: true
                }
            }, 503));
            vi.stubGlobal("fetch", fetch);
            await expect(action(oauth(), host)).rejects.toMatchObject({
                code: "TENANT_REGISTRY_UNAVAILABLE", reconciliationRequired: true
            });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
    });
});

describe("read-only sign-in diagnostic", () => {
    it("uses fresh panel-only PKCE and only exchanges a code and requests a diagnostic, without saving a connection", async () => {
        const storage = { setItem: vi.fn(), removeItem: vi.fn(), getItem: vi.fn() };
        vi.stubGlobal("localStorage", storage);
        vi.stubGlobal("sessionStorage", storage);
        const challenges = [];
        for (const redirect of redirects) {
            const sdk = oauth(redirect);
            const fetch = vi.fn().mockResolvedValueOnce(exchanged())
                .mockResolvedValueOnce(json({ requestId: "diagnostic-request", data: diagnosticData }));
            vi.stubGlobal("fetch", fetch);
            const report = await runSignInDiagnostic(sdk);
            const authorize = sdk.authorize.mock.calls[0]![0];
            const exchange = JSON.parse(fetch.mock.calls[0]![1].body);
            expect(authorize.clientId).toBe(OAUTH_CLIENT_ID);
            expect(authorize.scope.split(" ")).not.toContain("offline_access");
            expect(authorize.codeChallenge).toBe(createHash("sha256").update(exchange.codeVerifier).digest("base64url"));
            challenges.push(authorize.codeChallenge);
            expect(fetch.mock.calls.map(call => call[0])).toEqual([DEFAULT_OAUTH_EXCHANGE_URL, DEFAULT_WORKFRONT_PROXY_URL]);
            expect(fetch.mock.calls[1]![1]).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
            expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({ operation: "diagnoseSignIn" });
            expect(fetch.mock.calls[1]![1].headers.Authorization).toBe(`Bearer ${token.access_token}`);
            expect(report).toEqual({ requestId: "diagnostic-request", data: diagnosticData });
            expect(JSON.stringify(report)).not.toContain(token.access_token);
        }
        expect(new Set(challenges).size).toBe(2);
        expect(storage.setItem).not.toHaveBeenCalled();
        expect(storage.removeItem).not.toHaveBeenCalled();
    });

    it("does not continue after popup cancellation or token-exchange failure and never replays the code", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const cancelled = oauth();
        cancelled.authorize.mockResolvedValue({
            id: "authorization", code: "", redirectUri: redirects[0]!,
            result: { status: AuthorizationStatus.POPUP_CLOSED, description: "" }
        });
        await expect(runSignInDiagnostic(cancelled)).rejects.toMatchObject({
            code: "OAUTH_AUTHORIZATION_FAILED", message: expect.stringContaining("did not complete")
        });
        expect(fetch).not.toHaveBeenCalled();
        fetch.mockResolvedValueOnce(json({ requestId: "exchange-failure", error: {
            code: "OAUTH_EXCHANGE_UNCONFIRMED", message: "Start a new sign-in."
        } }, 503));
        await expect(runSignInDiagnostic(oauth())).rejects.toMatchObject({
            code: "OAUTH_EXCHANGE_UNCONFIRMED", requestId: "exchange-failure",
            message: expect.stringContaining("did not complete")
        });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("keeps Adobe sign-in success distinct from an older or unavailable diagnostic backend", async () => {
        for (const code of ["UNSUPPORTED_OPERATION", "TENANT_SERVICES_UNAVAILABLE"]) {
            const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json({
                requestId: "diagnostic-failure", error: { code, message: "Diagnostic unavailable." }
            }, 400));
            vi.stubGlobal("fetch", fetch);
            await expect(runSignInDiagnostic(oauth())).rejects.toMatchObject({
                code, requestId: "diagnostic-failure", message: expect.stringContaining("sign-in completed")
            });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
    });

    it("rejects inconsistent verification claims or profile/token fields rather than reporting a successful check", async () => {
        for (const data of [
            { ...diagnosticData, organizationScope: "configuredBackend" },
            { ...diagnosticData, organizationAccess: { ...diagnosticData.organizationAccess, status: "verified" },
                adobeIdentity: { ...diagnosticData.adobeIdentity, status: "failed" } },
            { ...diagnosticData, workfrontAccess: { ...diagnosticData.workfrontAccess, status: "verified" },
                workfrontHost: "untrusted.example" },
            { ...diagnosticData, access_token: token.access_token }
        ]) {
            const fetch = vi.fn().mockResolvedValueOnce(exchanged())
                .mockResolvedValueOnce(json({ requestId: "invalid-diagnostic", data }));
            vi.stubGlobal("fetch", fetch);
            await expect(runSignInDiagnostic(oauth())).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
            expect(fetch).toHaveBeenCalledTimes(2);
        }
    });
});

describe("Adobe OAuth connection", () => {
    it("uses fresh S256 PKCE, accepts both exact SDK callbacks and verifies read-only access before connecting", async () => {
        const challenges = [];
        for (const redirect of redirects) {
            const sdk = oauth(redirect);
            const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(api()).mockResolvedValueOnce(templates());
            vi.stubGlobal("fetch", fetch);
            const settings = await connectToWorkfront(sdk);
            const request = sdk.authorize.mock.calls[0]![0];
            const exchange = fetch.mock.calls[0]![1];
            const body = JSON.parse(exchange.body);
            const verifier = body.codeVerifier;
            expect(verifier).toMatch(/^[a-zA-Z0-9_-]{43}$/);
            expect(request.codeChallenge).toBe(createHash("sha256").update(verifier).digest("base64url"));
            expect(request.additionalParameters?.get("code_challenge_method")).toBe("S256");
            expect(request.scope.split(" ")).not.toContain("read_organizations");
            expect(request.scope.split(" ")).not.toContain("offline_access");
            expect(request.clientId).toBe(OAUTH_CLIENT_ID);
            expect(fetch.mock.calls[0]![0]).toBe(DEFAULT_OAUTH_EXCHANGE_URL);
            expect(body).toEqual({ code: "one-time-code", codeVerifier: verifier, redirectUri: redirect });
            expect(exchange).toMatchObject({ method: "POST", credentials: "omit", redirect: "error" });
            expect(exchange.headers).toEqual({ "Content-Type": "application/json", Accept: "application/json" });
            expect(fetch.mock.calls.slice(1).map(call => call[0])).toEqual([
                DEFAULT_WORKFRONT_PROXY_URL, DEFAULT_APPROVAL_PROXY_URL
            ]);
            expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
                operation: "apiRequest", tokenType: "Bearer", method: "GET", path: "PROJ/search",
                query: { fields: "ID", $$LIMIT: 1, $$FIRST: 0 }
            });
            expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual({ operation: "listTemplates" });
            expect(settings).toMatchObject({
                workfrontToken: token.access_token, invocationToken: token.access_token,
                workfrontTokenType: "Bearer", imsOrgId: DEFAULT_IMS_ORG_ID
            });
            expect(settings.oauthExpiresAt! - Date.now()).toBeGreaterThan(3_590_000);
            challenges.push(request.codeChallenge);
        }
        expect(new Set(challenges).size).toBe(2);
    });

    it("explains blocked-popup recovery without automatically retrying, and permits a fresh sign-in attempt", async () => {
        const sdk = oauth();
        sdk.authorize.mockResolvedValueOnce({
            id: "blocked-authorization", code: "", redirectUri: redirects[0]!,
            result: { status: AuthorizationStatus.POPUP_BLOCKED, description: "" }
        });
        const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(api()).mockResolvedValueOnce(templates());
        vi.stubGlobal("fetch", fetch);
        await expect(connectToWorkfront(sdk)).rejects.toMatchObject({
            code: "OAUTH_AUTHORIZATION_FAILED",
            message: expect.stringContaining("Allow popups for Adobe Express, then start sign-in again from this panel. " +
                "Opening the previously blocked popup manually will not complete this connection.")
        });
        expect(sdk.authorize).toHaveBeenCalledTimes(1);
        expect(fetch).not.toHaveBeenCalled();

        expect(await connectToWorkfront(sdk)).toMatchObject({ workfrontToken: token.access_token });
        expect(sdk.authorize).toHaveBeenCalledTimes(2);
        expect(sdk.authorize.mock.calls[0]![0].codeChallenge).not.toBe(sdk.authorize.mock.calls[1]![0].codeChallenge);
    });

    it("does not exchange a code after popup cancellation or a mismatched callback", async () => {
        const fetch = vi.fn();
        vi.stubGlobal("fetch", fetch);
        const cancelled = oauth();
        cancelled.authorize.mockResolvedValue({
            id: "authorization", code: "", redirectUri: redirects[0]!,
            result: { status: AuthorizationStatus.POPUP_CLOSED, description: "" }
        });
        await expect(connectToWorkfront(cancelled)).rejects.toMatchObject({ code: "OAUTH_AUTHORIZATION_FAILED" });
        await expect(connectToWorkfront(oauth("https://attacker.example/callback"))).rejects.toMatchObject({
            code: "OAUTH_CALLBACK_INVALID"
        });
        expect(fetch).not.toHaveBeenCalled();
    });

    it("does not try proxies after denied or malformed token exchanges", async () => {
        for (const response of [
            json({ error: "invalid_grant" }, 400),
            exchanged({ ...token, token_type: "unexpected" }),
            exchanged({ ...token, access_token: "invalid token" }),
            exchanged({ ...token, expires_in: 0 })
        ]) {
            const fetch = vi.fn().mockResolvedValueOnce(response);
            vi.stubGlobal("fetch", fetch);
            await expect(connectToWorkfront(oauth())).rejects.toThrow();
            expect(fetch).toHaveBeenCalledTimes(1);
        }
    });

    it("fails closed on proxy permissions without trying a different token or any writes", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(json({
            requestId: "denied", error: { code: "INVOCATION_PERMISSION_DENIED", message: "Denied." }
        }, 403));
        vi.stubGlobal("fetch", fetch);
        await expect(connectToWorkfront(oauth())).rejects.toMatchObject({
            code: "INVOCATION_PERMISSION_DENIED", requestId: "denied",
            message: expect.stringContaining("read_organizations")
        });
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("preserves exchange diagnostics and never retries a code when the backend cannot confirm the outcome", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(json({
            requestId: "exchange-unknown",
            error: {
                code: "OAUTH_EXCHANGE_UNCONFIRMED", message: "Start a new sign-in; do not retry this code.",
                retryable: false, reconciliationRequired: false
            }
        }, 503));
        vi.stubGlobal("fetch", fetch);
        await expect(connectToWorkfront(oauth())).rejects.toMatchObject({
            code: "OAUTH_EXCHANGE_UNCONFIRMED", requestId: "exchange-unknown"
        });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("does not connect when Workfront is accessible but approval access is denied", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(api()).mockResolvedValueOnce(json({
            requestId: "denied", error: { code: "WORKFRONT_PERMISSION_DENIED", message: "Approval access denied." }
        }, 403));
        vi.stubGlobal("fetch", fetch);
        await expect(connectToWorkfront(oauth())).rejects.toMatchObject({ code: "WORKFRONT_PERMISSION_DENIED" });
        expect(fetch).toHaveBeenCalledTimes(3);
    });

    it("blocks proxy requests at the exact token-expiration boundary", async () => {
        const fetch = vi.fn().mockResolvedValueOnce(exchanged()).mockResolvedValueOnce(api()).mockResolvedValueOnce(templates());
        vi.stubGlobal("fetch", fetch);
        const settings = await connectToWorkfront(oauth());
        fetch.mockClear();
        vi.useFakeTimers();
        vi.setSystemTime(settings.oauthExpiresAt!);
        await expect(requestProxy(settings, settings.proxyUrl, { operation: "listTemplates" }, z.unknown()))
            .rejects.toMatchObject({ code: "AUTHENTICATION_EXPIRED", reconciliationRequired: false });
        expect(fetch).not.toHaveBeenCalled();
    });
});
