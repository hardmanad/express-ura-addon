import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import {
    DEFAULT_APPROVAL_PROXY_URL, DEFAULT_IMS_ORG_ID, DEFAULT_WORKFRONT_HOST, DEFAULT_WORKFRONT_PROXY_URL,
    OAUTH_CLIENT_ID, OAUTH_SCOPES, validateConnection, type ConnectionSettings
} from "../config";
import { IntegrationError } from "./http";

const authorizationUrl = "https://ims-na1.adobelogin.com/ims/authorize/v2";
const redirectUris = new Set([
    "https://express.adobe.com/static/oauth-redirect.html",
    "https://new.express.adobe.com/static/oauth-redirect.html"
]);
export const tokenSchema = z.object({
    access_token: z.string().min(1).refine(value => !/\s/.test(value)),
    token_type: z.string().regex(/^bearer$/i),
    expires_in: z.number().int().positive()
});
const authorizationErrors: Record<string, string> = {
    POPUP_CLOSED: "Sign-in was cancelled. Select Connect to Workfront to try again.",
    POPUP_BLOCKED: "Your browser blocked the sign-in popup. Allow popups for Adobe Express, then start sign-in again " +
        "from this panel. Opening the previously blocked popup manually will not complete this connection.",
    POPUP_TIMEOUT: "Sign-in timed out. Select Connect to Workfront to try again.",
    FAILED: "Adobe sign-in was not approved. Check this application's access and try again.",
    RESTRICTED_CLIENT_ID: "Adobe Express did not permit this OAuth client. Check its registration."
};

function base64Url(bytes: Uint8Array): string {
    return btoa(String.fromCharCode(...bytes)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export async function authorizeCode(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, clientId = OAUTH_CLIENT_ID, scope = OAUTH_SCOPES
) {
    const verifier = base64Url(crypto.getRandomValues(new Uint8Array(32)));
    const challenge = base64Url(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(verifier))));
    const authorization = await oauth.authorize({
        authorizationUrl, clientId, scope, codeChallenge: challenge,
        additionalParameters: new Map([["code_challenge_method", "S256"]])
    });
    if (authorization.result.status !== "SUCCESS") {
        throw new IntegrationError(authorizationErrors[authorization.result.status] ??
            "Adobe sign-in could not complete. Try again or check the OAuth registration.", "OAUTH_AUTHORIZATION_FAILED");
    }
    if (!authorization.code || !redirectUris.has(authorization.redirectUri)) {
        throw new IntegrationError("Adobe returned an unexpected sign-in callback. No token exchange was attempted.",
            "OAUTH_CALLBACK_INVALID");
    }
    return { code: authorization.code, codeVerifier: verifier, redirectUri: authorization.redirectUri };
}

export function connectionFromToken(token: z.infer<typeof tokenSchema>, receivedAt = Date.now()): ConnectionSettings {
    return validateConnection({
        workfrontHost: DEFAULT_WORKFRONT_HOST, workfrontProxyUrl: DEFAULT_WORKFRONT_PROXY_URL,
        proxyUrl: DEFAULT_APPROVAL_PROXY_URL, imsOrgId: DEFAULT_IMS_ORG_ID,
        workfrontToken: token.access_token, workfrontTokenType: "Bearer",
        invocationToken: token.access_token, oauthExpiresAt: receivedAt + token.expires_in * 1000
    });
}
