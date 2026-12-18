import type { AddOnSDKAPI, ClientStorage } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OAUTH_SESSION_URL, OAUTH_WEB_CLIENT_ID } from "../src/config";
import { requestProxy } from "../src/services/proxy";
import defaultDeployment from "../src/deployment.defaults.json";
import {
    disconnectRememberedSession, restoreRememberedSession, startRememberedSession,
    startRememberedTenantSession, restoreRememberedTenantSession, disconnectRememberedTenantSession, rememberedTenantHost,
    forgetTenantBrowserReference
} from "../src/services/session";

vi.mock("https://express.adobe.com/static/add-on-sdk/sdk.js", () => ({}));
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), {
    status, headers: { "Content-Type": "application/json" }
});
const data = (body: unknown) => json({ requestId: "test", data: body });
const api = () => json({ requestId: "read", delivery: "inline", upstreamStatus: 200, data: [] });
const templates = () => data({ templates: [] });
let sequence = 0;
function setup() {
    const values = new Map<string, unknown>();
    const storage: ClientStorage = {
        getItem: vi.fn(async key => values.get(key)),
        setItem: vi.fn(async (key, value) => { values.set(key, value); }),
        removeItem: vi.fn(async key => { values.delete(key); }),
        clear: vi.fn(async () => { values.clear(); }),
        keys: vi.fn(async () => [...values.keys()])
    };
    const token = {
        sessionId: String(++sequence).padEnd(43, "s"),
        sessionExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        access_token: "synthetic-access-token", token_type: "Bearer", expires_in: 3600
    };
    const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>().mockResolvedValue({
        id: "authorization", code: "one-time-code", redirectUri: "https://express.adobe.com/static/oauth-redirect.html",
        result: { status: "SUCCESS", description: "" }
    }) };
    const fetch = vi.fn().mockResolvedValueOnce(data(token)).mockResolvedValueOnce(api()).mockResolvedValueOnce(templates());
    vi.stubGlobal("fetch", fetch);
    return { storage, values, token, oauth, fetch };
}
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });

const tenantConnection = {
    serviceMode: "multiTenant", registered: true,
    tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa",
    imsOrgId: `${"1".repeat(24)}@AdobeOrg`, workfrontHost: "customer.my.workfront.adobe.com",
    submission: { allowed: false, code: "TENANT_SUBMISSION_NOT_READY", message: "Not ready.", deliveryStatus: "unverified" }
};
async function setupTenant() {
    const h = setup();
    const response = { ...h.token, connection: tenantConnection };
    h.fetch.mockReset().mockResolvedValueOnce(data(response));
    const settings = await startRememberedTenantSession(h.oauth, h.storage, tenantConnection.workfrontHost);
    return { ...h, settings, response };
}

describe("remembered registered-instance sessions", () => {
    it("uses one fresh confidential sign-in for explicit organization setup and remembers the returned bound session", async () => {
        const { storage, values, oauth, fetch, token } = setup();
        fetch.mockReset().mockResolvedValueOnce(data({ ...token, connection: tenantConnection }));
        const settings = await startRememberedTenantSession(oauth, storage, tenantConnection.workfrontHost, {
            setupOrganization: true
        });
        expect(oauth.authorize).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledOnce();
        expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({
            operation: "setupTenant", host: tenantConnection.workfrontHost, code: "one-time-code"
        });
        expect(settings.oauthSessionId).toBe(token.sessionId);
        const key = [...values.keys()].find(key => key.includes(".tenant.v2."))!;
        expect(values.get(key)).toMatchObject({ sessionId: token.sessionId,
            tenantId: tenantConnection.tenantId, connectionId: tenantConnection.connectionId });
        expect(await rememberedTenantHost(storage)).toBe(tenantConnection.workfrontHost);
    });
    it("clears only the deleted or abandoned account's local capability without touching document metadata or invoking revoked sessions", async () => {
        const { storage, values, fetch } = await setupTenant();
        const before = fetch.mock.calls.length;
        const other = "unrelated.my.workfront.adobe.com";
        const ownKey = [...values.keys()].find(key => key.includes(".tenant.v2."))!;
        values.set(ownKey.replace(tenantConnection.workfrontHost, other), { unrelated: true });
        values.set("unrelated-browser-preference", "keep");
        await forgetTenantBrowserReference(storage, tenantConnection.workfrontHost);
        expect(values.has(ownKey)).toBe(false);
        expect(await rememberedTenantHost(storage)).toBeNull();
        expect(values.get(ownKey.replace(tenantConnection.workfrontHost, other))).toEqual({ unrelated: true });
        expect(values.get("unrelated-browser-preference")).toBe("keep");
        expect(fetch).toHaveBeenCalledTimes(before);
        expect(storage.clear).not.toHaveBeenCalled();
    });

    it("does not rediscover an older saved account after panel-only account deletion without a last-instance pointer", async () => {
        const { storage, values } = await setupTenant();
        const ownKey = [...values.keys()].find(key => key.includes(".tenant.v2."))!;
        const saved = values.get(ownKey);
        values.delete([...values.keys()].find(key => key.endsWith(".tenant.lastHost.v1"))!);
        await forgetTenantBrowserReference(storage, "removed.my.workfront.adobe.com");
        expect(await rememberedTenantHost(storage)).toBeNull();
        expect(values.get(ownKey)).toEqual(saved);
    });
    it("never reads, refreshes or deletes an old single-tenant account in a multi-tenant deployment", async () => {
        const { storage, fetch } = setup();
        try {
            vi.stubGlobal("__ADDON_DEPLOYMENT__", { ...defaultDeployment, serviceMode: "multiTenant" });
            vi.resetModules();
            const selected = await import("../src/services/session");
            expect(await selected.restoreRememberedSession(storage)).toBeNull();
            expect(storage.getItem).not.toHaveBeenCalled();
            expect(storage.removeItem).not.toHaveBeenCalled();
            expect(fetch).not.toHaveBeenCalled();
        } finally { vi.unstubAllGlobals(); vi.resetModules(); }
    });

    it("uses confidential PKCE and stores only an isolated capability and immutable tenant descriptor", async () => {
        const { values, oauth, fetch, settings, token, storage } = await setupTenant();
        expect(oauth.authorize.mock.calls[0]![0]).toMatchObject({
            clientId: OAUTH_WEB_CLIENT_ID, codeChallenge: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/)
        });
        expect(oauth.authorize.mock.calls[0]![0].scope).toContain("offline_access");
        expect(fetch).toHaveBeenCalledTimes(1);
        expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({
            operation: "exchangeTenant", host: tenantConnection.workfrontHost, code: "one-time-code"
        });
        expect(settings).toMatchObject({
            workfrontHost: tenantConnection.workfrontHost, imsOrgId: tenantConnection.imsOrgId,
            tenantConnection: { tenantId: tenantConnection.tenantId, connectionId: tenantConnection.connectionId }
        });
        const [key, saved] = [...values.entries()][0]!;
        expect(key).toContain(`.tenant.v2.${tenantConnection.workfrontHost}`);
        expect(saved).toEqual({
            sessionId: token.sessionId, sessionExpiresAt: token.sessionExpiresAt, clientId: OAUTH_WEB_CLIENT_ID,
            workfrontHost: tenantConnection.workfrontHost, imsOrgId: tenantConnection.imsOrgId,
            tenantId: tenantConnection.tenantId, connectionId: tenantConnection.connectionId
        });
        expect(JSON.stringify(saved)).not.toContain(token.access_token);
        fetch.mockClear();
        expect(await restoreRememberedSession(storage)).toBeNull();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("finds the last remembered tenant and resumes automatically without OAuth or extending its expiry", async () => {
        const { storage, response, fetch, oauth, token } = await setupTenant();
        fetch.mockReset().mockResolvedValueOnce(data(response));
        vi.mocked(storage.getItem).mockClear();
        const host = await rememberedTenantHost(storage);
        expect(host).toBe(tenantConnection.workfrontHost);
        expect(await restoreRememberedTenantSession(storage, host!)).toMatchObject({
            oauthSessionId: token.sessionId, oauthSessionExpiresAt: token.sessionExpiresAt
        });
        expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({
            operation: "resumeTenant", host: tenantConnection.workfrontHost, sessionId: token.sessionId
        });
        expect(oauth.authorize).toHaveBeenCalledTimes(1);
    });

    it("rejects replaced tenants, customer hosts, organizations, connections and session credentials", async () => {
        const { storage, fetch, response } = await setupTenant();
        for (const changed of [
            { tenantId: "replacement-tenant-aaaa" }, { connectionId: "replacement-connection-aaaa" },
            { imsOrgId: `${"2".repeat(24)}@AdobeOrg` }, { workfrontHost: "other.my.workfront.adobe.com" }
        ]) {
            fetch.mockReset().mockResolvedValueOnce(data({ ...response, connection: { ...tenantConnection, ...changed } }));
            await expect(restoreRememberedTenantSession(storage, tenantConnection.workfrontHost))
                .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
            expect(fetch).toHaveBeenCalledTimes(1);
        }
        fetch.mockReset().mockResolvedValueOnce(data({ ...response, sessionId: "different".padEnd(43, "s") }));
        await expect(restoreRememberedTenantSession(storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        fetch.mockReset().mockResolvedValueOnce(data({ ...response, sessionExpiresAt: response.sessionExpiresAt + 1 }));
        await expect(restoreRememberedTenantSession(storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("refreshes through the tenant operation once and forwards the fresh individual token with the registered org", async () => {
        vi.useFakeTimers();
        const { settings, token, fetch, response } = await setupTenant();
        vi.setSystemTime(settings.oauthExpiresAt! - 30_000);
        fetch.mockReset().mockImplementation(async (url: string) => url === OAUTH_SESSION_URL ?
            data({ ...response, access_token: "fresh-tenant-token" }) : json({ ok: true }));
        await Promise.all([1, 2, 3].map(() => requestProxy(settings, settings.workfrontProxyUrl, {}, z.object({ ok: z.literal(true) }))));
        const sessions = fetch.mock.calls.filter(call => call[0] === OAUTH_SESSION_URL);
        expect(sessions).toHaveLength(1);
        expect(JSON.parse(sessions[0]![1].body)).toEqual({
            operation: "resumeTenant", host: tenantConnection.workfrontHost, sessionId: token.sessionId
        });
        for (const call of fetch.mock.calls.filter(call => call[0] !== OAUTH_SESSION_URL)) {
            expect(call[1].headers.Authorization).toBe("Bearer fresh-tenant-token");
            expect(call[1].headers["X-Workfront-Access-Token"]).toBe("fresh-tenant-token");
            expect(call[1].headers["x-gw-ims-org-id"]).toBe(tenantConnection.imsOrgId);
        }
    });

    it("keeps the revocation capability after failure and never reads or erases another host or the legacy account", async () => {
        const { storage, values, settings, fetch } = await setupTenant();
        values.set("unrelated-legacy-session", { sessionId: "legacy" });
        const key = [...values.keys()][0]!;
        const otherKey = key.replace(tenantConnection.workfrontHost, "other.my.workfront.adobe.com");
        values.set(otherKey, { sessionId: "other" });
        fetch.mockReset().mockRejectedValueOnce(new TypeError("Synthetic outage"));
        await expect(disconnectRememberedTenantSession(storage, tenantConnection.workfrontHost, settings))
            .rejects.toMatchObject({ code: "NETWORK_ERROR" });
        expect(values.size).toBe(4);
        fetch.mockReset().mockResolvedValueOnce(data({ disconnected: true }));
        await disconnectRememberedTenantSession(storage, tenantConnection.workfrontHost, settings);
        expect(JSON.parse(fetch.mock.calls[0]![1].body).operation).toBe("disconnectTenant");
        expect(values.has(key)).toBe(false);
        expect(values.size).toBe(3);
        expect(await rememberedTenantHost(storage)).toBe(tenantConnection.workfrontHost);
        expect(await restoreRememberedTenantSession(storage, tenantConnection.workfrontHost)).toBeNull();
    });

    it("revokes a new tenant grant when browser persistence fails and does not report successful sign-in", async () => {
        const { storage, oauth, fetch, token } = setup();
        fetch.mockReset().mockResolvedValueOnce(data({ ...token, connection: tenantConnection }))
            .mockResolvedValueOnce(data({ disconnected: true }));
        vi.mocked(storage.setItem).mockRejectedValueOnce(new Error("Browser storage full"));
        await expect(startRememberedTenantSession(oauth, storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "OAUTH_CONNECTION_FAILED", message: expect.stringContaining("Browser storage full") });
        expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
            operation: "disconnectTenant", sessionId: token.sessionId, host: tenantConnection.workfrontHost
        });
    });

    it("allows explicit recovery of corrupted saved metadata without pretending an unknown capability was revoked", async () => {
        const { storage, values, token, fetch } = await setupTenant();
        const key = [...values.keys()][0]!;
        values.set(key, { sessionId: token.sessionId, clientId: "corrupted-metadata" });
        await expect(restoreRememberedTenantSession(storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "SESSION_INVALID" });
        fetch.mockReset().mockResolvedValueOnce(data({ disconnected: true }));
        await disconnectRememberedTenantSession(storage, tenantConnection.workfrontHost);
        expect(JSON.parse(fetch.mock.calls[0]![1].body).sessionId).toBe(token.sessionId);
        expect(values.has(key)).toBe(false);
        values.set(key, { sessionId: "invalid" });
        fetch.mockClear();
        await expect(disconnectRememberedTenantSession(storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "SESSION_INVALID", message: expect.stringContaining("could not be identified") });
        expect(values.has(key)).toBe(false);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("does not retry unknown tenant resumes, and blocks an expired browser capability before networking", async () => {
        vi.useFakeTimers();
        const { storage, token, fetch } = await setupTenant();
        fetch.mockReset().mockRejectedValueOnce(new TypeError("Synthetic lost acknowledgment"));
        await expect(restoreRememberedTenantSession(storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "NETWORK_ERROR" });
        expect(fetch).toHaveBeenCalledTimes(1);
        fetch.mockClear();
        vi.setSystemTime(token.sessionExpiresAt);
        await expect(restoreRememberedTenantSession(storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "SESSION_EXPIRED", message: expect.stringContaining("30-day limit") });
        expect(await rememberedTenantHost(storage)).toBe(tenantConnection.workfrontHost);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("discovers a lone older tenant session without reading legacy or other-workspace accounts, and retains its address after expiry", async () => {
        const { storage, values, fetch } = setup();
        const otherWorkspace = "other-workspace.tenant.v2.elsewhere.my.workfront.adobe.com";
        values.set(otherWorkspace, { sessionId: "unrelated" });
        values.set("unrelated-legacy-session", { sessionId: "legacy" });
        expect(await rememberedTenantHost(storage)).toBeUndefined();
        const key = `${defaultDeployment.sessionStorageKey}.tenant.v2.${tenantConnection.workfrontHost}`;
        values.set(key, {
            sessionId: "s".repeat(43), sessionExpiresAt: Date.now() - 1, clientId: OAUTH_WEB_CLIENT_ID,
            workfrontHost: tenantConnection.workfrontHost, imsOrgId: tenantConnection.imsOrgId,
            tenantId: tenantConnection.tenantId, connectionId: tenantConnection.connectionId
        });
        const host = await rememberedTenantHost(storage);
        expect(host).toBe(tenantConnection.workfrontHost);
        await expect(restoreRememberedTenantSession(storage, host!)).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
        expect(values.has(key)).toBe(false);
        expect(await rememberedTenantHost(storage)).toBe(host);
        expect(values.has(otherWorkspace)).toBe(true);
        expect(values.has("unrelated-legacy-session")).toBe(true);
        expect(fetch).not.toHaveBeenCalled();
    });

    it("does not choose an arbitrary older saved account when there is no last-instance reference", async () => {
        const { storage, values, fetch } = setup();
        const prefix = `${defaultDeployment.sessionStorageKey}.tenant.v2.`;
        for (const host of ["first.my.workfront.adobe.com", "second.my.workfront.adobe.com"]) values.set(prefix + host, {});
        expect(await rememberedTenantHost(storage)).toBeUndefined();
        expect(storage.setItem).not.toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("revokes the new session if saving the last-instance reference fails", async () => {
        const { storage, values, oauth, fetch, token } = setup();
        fetch.mockReset().mockResolvedValueOnce(data({ ...token, connection: tenantConnection }))
            .mockResolvedValueOnce(data({ disconnected: true }));
        vi.mocked(storage.setItem).mockImplementation(async (key, value) => {
            if (key.endsWith(".lastHost.v1")) throw new Error("Cannot remember address");
            values.set(key, value);
        });
        await expect(startRememberedTenantSession(oauth, storage, tenantConnection.workfrontHost))
            .rejects.toMatchObject({ code: "OAUTH_CONNECTION_FAILED", message: expect.stringContaining("Cannot remember address") });
        expect(values.size).toBe(0);
        expect(JSON.parse(fetch.mock.calls[1]![1].body).operation).toBe("disconnectTenant");
    });
});

describe("remembered OAuth sessions", () => {
    it("uses the Web App credential with PKCE and stores only a session credential, then restores without a popup", async () => {
        const { storage, values, token, oauth, fetch } = setup();
        await startRememberedSession(oauth, storage);
        const request = oauth.authorize.mock.calls[0]![0];
        expect(request.clientId).toBe(OAUTH_WEB_CLIENT_ID);
        expect(request.scope.split(" ")).toContain("offline_access");
        expect(request.codeChallenge).toMatch(/^[A-Za-z0-9_-]{43}$/);
        expect(fetch.mock.calls[0]![0]).toBe(OAUTH_SESSION_URL);
        expect(JSON.parse(fetch.mock.calls[0]![1].body)).toMatchObject({ operation: "exchange", code: "one-time-code" });
        const saved = [...values.values()][0];
        expect(saved).toEqual({ sessionId: token.sessionId, sessionExpiresAt: token.sessionExpiresAt, clientId: OAUTH_WEB_CLIENT_ID });
        expect(JSON.stringify(saved)).not.toContain("synthetic-access-token");
        fetch.mockReset().mockResolvedValueOnce(data(token)).mockResolvedValueOnce(api()).mockResolvedValueOnce(templates());
        expect(await restoreRememberedSession(storage)).toMatchObject({ oauthSessionId: token.sessionId });
        expect(JSON.parse(fetch.mock.calls[0]![1].body)).toEqual({ operation: "resume", sessionId: token.sessionId });
        expect(oauth.authorize).toHaveBeenCalledTimes(1);
    });
    it("never reads, clears or sends another workspace's saved session to the selected endpoint", async () => {
        const { storage, values, fetch } = setup();
        const oldKey = "workfront.oauthSession.v1";
        values.set(oldKey, { sessionId: "old".padEnd(43, "s"), sessionExpiresAt: Date.now() + 100000,
            clientId: OAUTH_WEB_CLIENT_ID });
        vi.stubGlobal("__ADDON_DEPLOYMENT__", {
            proxyBaseUrl: "https://synthetic-new.adobeioruntime.net/api/v1/web/expressuraproxy",
            spaClientId: "a".repeat(32), webClientId: "b".repeat(32), imsOrgId: `${"0".repeat(24)}@AdobeOrg`,
            workfrontHost: "synthetic.my.workfront.adobe.com", sessionStorageKey: "synthetic-workspace-session-key"
        });
        vi.resetModules();
        try {
            const selected = await import("../src/services/session");
            expect(await selected.restoreRememberedSession(storage)).toBeNull();
            await selected.disconnectRememberedSession(storage);
            expect(values.has(oldKey)).toBe(true);
            expect(fetch).not.toHaveBeenCalled();
            expect(storage.getItem).toHaveBeenCalledWith("synthetic-workspace-session-key");
        } finally {
            vi.unstubAllGlobals();
            vi.resetModules();
        }
    });

    it("deduplicates near-expiry refreshes and supplies the fresh token to every pending proxy request", async () => {
        vi.useFakeTimers();
        const { storage, token, oauth, fetch } = setup();
        const settings = await startRememberedSession(oauth, storage);
        vi.setSystemTime(settings.oauthExpiresAt! - 30_000);
        fetch.mockReset().mockImplementation(async (url: string) => url === OAUTH_SESSION_URL ?
            data({ ...token, access_token: "fresh-token" }) : json({ ok: true }));
        await Promise.all([1, 2, 3].map(() => requestProxy(settings, settings.proxyUrl, {}, z.object({ ok: z.literal(true) }))));
        expect(fetch.mock.calls.filter(call => call[0] === OAUTH_SESSION_URL)).toHaveLength(1);
        const proxyCalls = fetch.mock.calls.filter(call => call[0] !== OAUTH_SESSION_URL);
        expect(proxyCalls).toHaveLength(3);
        for (const call of proxyCalls) {
            expect(call[1].headers.Authorization).toBe("Bearer fresh-token");
            expect(call[1].headers["X-Workfront-Access-Token"]).toBe("fresh-token");
        }
    });

    it("enforces absolute browser-session expiry even if a cached access token was once valid", async () => {
        vi.useFakeTimers();
        const { storage, token, oauth, fetch } = setup();
        const settings = await startRememberedSession(oauth, storage);
        fetch.mockClear();
        vi.setSystemTime(token.sessionExpiresAt);
        await expect(requestProxy(settings, settings.proxyUrl, {}, z.unknown())).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
        await expect(restoreRememberedSession(storage)).rejects.toMatchObject({ code: "SESSION_EXPIRED" });
        expect(storage.removeItem).toHaveBeenCalled();
        expect(fetch).not.toHaveBeenCalled();
    });

    it("does not retry an uncertain resume or accept a response for a different session", async () => {
        const { storage, token, oauth, fetch } = setup();
        await startRememberedSession(oauth, storage);
        fetch.mockReset().mockResolvedValueOnce(json({
            requestId: "uncertain", error: { code: "SESSION_REFRESH_UNCONFIRMED", message: "Sign in again." }
        }, 503));
        await expect(restoreRememberedSession(storage)).rejects.toMatchObject({ code: "SESSION_REFRESH_UNCONFIRMED" });
        expect(fetch).toHaveBeenCalledTimes(1);
        fetch.mockReset().mockResolvedValueOnce(data({ ...token, sessionId: "other".padEnd(43, "x") }));
        await expect(restoreRememberedSession(storage)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("keeps the session reference when revocation fails and clears it only after confirmed disconnect", async () => {
        const { storage, values, oauth, fetch } = setup();
        const settings = await startRememberedSession(oauth, storage);
        fetch.mockReset().mockRejectedValueOnce(new TypeError("Network unavailable"));
        await expect(disconnectRememberedSession(storage, settings)).rejects.toMatchObject({ code: "NETWORK_ERROR" });
        expect(values.size).toBe(1);
        fetch.mockReset().mockResolvedValueOnce(data({ disconnected: true }));
        await disconnectRememberedSession(storage, settings);
        expect(values.size).toBe(0);
        expect(await restoreRememberedSession(storage)).toBeNull();
    });

    it("revokes a newly created session when browser persistence fails rather than claiming sign-in succeeded", async () => {
        const { storage, oauth, fetch } = setup();
        vi.mocked(storage.setItem).mockRejectedValueOnce(new Error("Browser storage is full."));
        fetch.mockResolvedValueOnce(data({ disconnected: true }));
        await expect(startRememberedSession(oauth, storage)).rejects.toMatchObject({
            code: "OAUTH_CONNECTION_FAILED", message: expect.stringContaining("Browser storage is full")
        });
        expect(JSON.parse(fetch.mock.calls[3]![1].body).operation).toBe("disconnect");
        expect(storage.removeItem).toHaveBeenCalled();
    });
});
