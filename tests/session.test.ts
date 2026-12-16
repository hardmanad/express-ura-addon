import type { AddOnSDKAPI, ClientStorage } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OAUTH_SESSION_URL, OAUTH_WEB_CLIENT_ID } from "../src/config";
import { requestProxy } from "../src/services/proxy";
import {
    disconnectRememberedSession, restoreRememberedSession, startRememberedSession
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
