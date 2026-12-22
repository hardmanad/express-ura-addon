import type { AddOnSDKAPI, ClientStorage } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import defaults from "../src/deployment.defaults.json";
import {
    startRememberedFixedSession, restoreRememberedFixedSession, disconnectRememberedFixedSession, ensureSessionAccess
} from "../src/services/session";
import { connectFixedInstallation, manageFixedCleanup } from "../src/services/fixed-installation";

vi.mock("https://express.adobe.com/static/add-on-sdk/sdk.js", () => ({}));
afterEach(() => { vi.unstubAllGlobals(); vi.useRealTimers(); });
const json = (data: unknown, status = 200) => new Response(JSON.stringify({ requestId: "synthetic", data }), {
    status, headers: { "Content-Type": "application/json" }
});
const connection = {
    serviceMode: "singleTenant", registered: true, tenantId: "tenant-fixed-aaaaaaaa",
    connectionId: "connection-fixed-aaaaaaaa", imsOrgId: defaults.imsOrgId, workfrontHost: defaults.workfrontHost,
    submission: { allowed: false, code: "TENANT_SUBMISSION_NOT_READY", message: "Use readiness.", deliveryStatus: "unverified" }
};
function setup() {
    const values = new Map<string, unknown>();
    const storage: ClientStorage = {
        getItem: vi.fn(async key => values.get(key)),
        setItem: vi.fn(async (key, value) => { values.set(key, value); }),
        removeItem: vi.fn(async key => { values.delete(key); }),
        keys: vi.fn(async () => [...values.keys()]), clear: vi.fn(async () => { values.clear(); })
    };
    const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>().mockResolvedValue({
        id: "authorization", code: "once-only-code", redirectUri: "https://express.adobe.com/static/oauth-redirect.html",
        result: { status: "SUCCESS", description: "" }
    }) };
    const token = {
        sessionId: "s".repeat(43), sessionExpiresAt: Date.now() + 30 * 24 * 60 * 60 * 1000,
        access_token: "individual-access-token", token_type: "Bearer", expires_in: 3600, connection
    };
    const fetch = vi.fn().mockImplementation(async () => json(token));
    vi.stubGlobal("fetch", fetch);
    return { values, storage, oauth, token, fetch };
}

describe("self-hosted individual OAuth", () => {
    it.each([false, true])("uses a fixed confidential exchange without host overrides (setup=%s)", async setupInstallation => {
        const h = setup();
        h.values.set("unrelated-preference", "keep");
        const settings = await startRememberedFixedSession(h.oauth, h.storage, { setupInstallation });
        expect(settings).toMatchObject({
            serviceMode: "singleTenant", workfrontHost: defaults.workfrontHost,
            workfrontToken: h.token.access_token, invocationToken: h.token.access_token,
            tenantConnection: { tenantId: connection.tenantId, connectionId: connection.connectionId }
        });
        expect(h.oauth.authorize.mock.calls[0]?.[0].scope).toContain("offline_access");
        expect(h.fetch).toHaveBeenCalledOnce();
        expect(JSON.parse(h.fetch.mock.calls[0]![1].body)).toEqual({
            operation: setupInstallation ? "setupFixed" : "exchangeFixed", code: "once-only-code",
            codeVerifier: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/),
            redirectUri: "https://express.adobe.com/static/oauth-redirect.html"
        });
        expect(JSON.stringify([...h.values.values()])).not.toContain(h.token.access_token);
        expect(h.values.get("unrelated-preference")).toBe("keep");
        const restored = await restoreRememberedFixedSession(h.storage);
        expect(restored.tenantConnection).toEqual(settings.tenantConnection);
        expect(JSON.parse(h.fetch.mock.calls[1]![1].body)).toEqual({ operation: "resumeFixed", sessionId: h.token.sessionId });
        h.fetch.mockResolvedValueOnce(json({ disconnected: true }));
        await disconnectRememberedFixedSession(h.storage, settings);
        expect(JSON.parse(h.fetch.mock.lastCall![1].body)).toEqual({ operation: "disconnectFixed", sessionId: h.token.sessionId });
        expect([...h.values.values()]).toEqual(["keep"]);
    });

    it.each([
        { serviceMode: "multiTenant" }, { workfrontHost: "other.my.workfront.adobe.com" },
        { imsOrgId: `${"f".repeat(24)}@AdobeOrg` }
    ])("rejects a foreign deployment response before saving a browser session: %s", async changed => {
        const h = setup();
        h.fetch.mockResolvedValueOnce(json({ ...h.token, connection: { ...connection, ...changed } }));
        await expect(startRememberedFixedSession(h.oauth, h.storage)).rejects.toThrow();
        expect(h.storage.setItem).not.toHaveBeenCalled();
        expect(h.fetch).toHaveBeenCalledOnce();
    });

    it("coalesces refreshes using the fixed bound session and does not send a host", async () => {
        const h = setup();
        const settings = await startRememberedFixedSession(h.oauth, h.storage);
        vi.useFakeTimers();
        vi.setSystemTime(Date.now() + 3600000);
        await Promise.all([ensureSessionAccess(settings), ensureSessionAccess(settings)]);
        expect(h.fetch).toHaveBeenCalledTimes(2);
        expect(JSON.parse(h.fetch.mock.lastCall![1].body)).toEqual({ operation: "resumeFixed", sessionId: settings.oauthSessionId });
    });

    it.each([false, true])("uses the individual SPA grant with no persisted session (setup=%s)", async adminSetup => {
        const h = setup();
        h.fetch.mockResolvedValueOnce(json(h.token)).mockResolvedValueOnce(json(connection));
        const settings = await connectFixedInstallation(h.oauth, adminSetup);
        expect(settings).toMatchObject({ serviceMode: "singleTenant", tenantConnection: {
            tenantId: connection.tenantId, connectionId: connection.connectionId
        } });
        expect(settings.oauthSessionId).toBeUndefined();
        expect(h.oauth.authorize.mock.calls[0]?.[0].scope).not.toContain("offline_access");
        expect(JSON.parse(h.fetch.mock.calls[1]![1].body)).toEqual({ operation: adminSetup ? "setupFixed" : "connectFixed" });
        expect(h.fetch.mock.calls[1]![1].headers.Authorization).toBe(`Bearer ${h.token.access_token}`);
        expect(h.storage.setItem).not.toHaveBeenCalled();
    });

    it("surfaces administrator setup denial without reading history or retrying the code", async () => {
        const h = setup();
        h.fetch.mockResolvedValueOnce(new Response(JSON.stringify({
            requestId: "synthetic", error: { code: "FIXED_SETUP_REQUIRED", message: "Ask an administrator.", retryable: false }
        }), { status: 403, headers: { "Content-Type": "application/json" } }));
        await expect(startRememberedFixedSession(h.oauth, h.storage)).rejects.toMatchObject({ code: "FIXED_SETUP_REQUIRED" });
        expect(h.fetch).toHaveBeenCalledOnce();
        expect(h.storage.setItem).not.toHaveBeenCalled();
    });

    it("authorizes cleanup with a fresh individual grant and the original job, never host overrides", async () => {
        const h = setup();
        const jobId = crypto.randomUUID();
        const status = { serviceMode: "singleTenant", workfrontHost: defaults.workfrontHost, imsOrgId: defaults.imsOrgId,
            jobId, phase: "removing", blockers: ["SUBSCRIPTION_OUTCOME_UNKNOWN"], subscriptionsRemoved: false };
        h.fetch.mockResolvedValueOnce(json(h.token)).mockResolvedValueOnce(json(status));
        expect(await manageFixedCleanup(h.oauth, { operation: "continueFixedCleanup", jobId })).toEqual(status);
        expect(JSON.parse(h.fetch.mock.calls[1]![1].body)).toEqual({ operation: "continueFixedCleanup", jobId });
        expect(h.storage.setItem).not.toHaveBeenCalled();
        h.fetch.mockResolvedValueOnce(json(h.token)).mockResolvedValueOnce(json({ ...status, jobId: crypto.randomUUID() }));
        await expect(manageFixedCleanup(h.oauth, { operation: "continueFixedCleanup", jobId }))
            .rejects.toMatchObject({ code: "INVALID_RESPONSE", reconciliationRequired: true });
    });

    it("does not accept subscription cleanup success with missing job or remaining blockers", async () => {
        const h = setup();
        for (const changed of [{ jobId: null }, { blockers: ["WORK_PENDING"] }, { subscriptionsRemoved: false }]) {
            h.fetch.mockResolvedValueOnce(json(h.token)).mockResolvedValueOnce(json({
                serviceMode: "singleTenant", workfrontHost: defaults.workfrontHost, imsOrgId: defaults.imsOrgId,
                jobId: crypto.randomUUID(), phase: "completed", blockers: [], subscriptionsRemoved: true, ...changed
            }));
            await expect(manageFixedCleanup(h.oauth, { operation: "getFixedCleanup" }))
                .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
        }
    });
});
