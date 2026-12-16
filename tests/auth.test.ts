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
