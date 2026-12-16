export const DEFAULT_WORKFRONT_HOST = "bilbroug.my.workfront.adobe.com";
export const DEFAULT_APPROVAL_PROXY_URL = "https://27200-expressuraproxy-stage.adobeioruntime.net/api/v1/web/expressuraproxy/approval-proxy";
export const DEFAULT_WORKFRONT_PROXY_URL = "https://27200-expressuraproxy-stage.adobeioruntime.net/api/v1/web/expressuraproxy/workfront-proxy";
export const DEFAULT_OAUTH_EXCHANGE_URL = "https://27200-expressuraproxy-stage.adobeioruntime.net/api/v1/web/expressuraproxy/oauth-code-exchange";
export const DEFAULT_IMS_ORG_ID = "33C1401053CF76370A490D4C@AdobeOrg";
export const OAUTH_CLIENT_ID = "c0a9ff877a784c63a6846f7679583b77";
export const OAUTH_SCOPES = "openid profile additional_info.projectedProductContext additional_info.roles";
export const OAUTH_WEB_CLIENT_ID = "1d8eef8a31ba46d6ae11d4971bb4b1cc";
export const OAUTH_SESSION_URL = "https://27200-expressuraproxy-stage.adobeioruntime.net/api/v1/web/expressuraproxy/oauth-session";
export const FRAME_POLL_INTERVAL_MS = 2500;
export const FRAME_POLL_TIMEOUT_MS = 120_000;
export const UPLOAD_POLL_INTERVAL_MS = 2000;
export const UPLOAD_POLL_TIMEOUT_MS = 12 * 60_000;

export interface ConnectionSettings {
    workfrontHost: string;
    workfrontToken: string;
    workfrontTokenType: "Bearer" | "sessionID";
    workfrontProxyUrl: string;
    proxyUrl: string;
    invocationToken: string;
    imsOrgId: string;
    oauthExpiresAt?: number;
    oauthSessionId?: string;
    oauthSessionExpiresAt?: number;
}

export function validateConnection(settings: ConnectionSettings): ConnectionSettings {
    const workfrontHost = settings.workfrontHost.trim().toLowerCase();
    if (!/^[a-z0-9-]+(?:\.my)?\.workfront(?:\.adobe)?\.com$/.test(workfrontHost)) {
        throw new Error("Enter a Workfront hostname, without a scheme, port, or path.");
    }
    const validateProxyUrl = (value: string) => {
        const url = new URL(value.trim());
        if (url.protocol !== "https:" || url.username || url.password || url.search || url.hash) {
            throw new Error("Proxy URLs must be HTTPS, without credentials, a query, or a fragment.");
        }
        return url.href;
    };
    const proxyUrl = validateProxyUrl(settings.proxyUrl);
    const workfrontProxyUrl = validateProxyUrl(settings.workfrontProxyUrl);
    if (settings.workfrontTokenType !== "Bearer" && settings.workfrontTokenType !== "sessionID") {
        throw new Error("Select the authentication type of your Workfront token.");
    }
    const normalizeToken = (token: string) => token.trim().replace(/^Bearer\s+/i, "");
    const workfrontToken = normalizeToken(settings.workfrontToken);
    const invocationToken = normalizeToken(settings.invocationToken);
    if (!workfrontToken || !invocationToken || /[\r\n]/.test(workfrontToken + invocationToken)) {
        throw new Error("Enter both a Workfront token and an action-invocation IMS token.");
    }
    if (!settings.imsOrgId.trim() || /[\r\n]/.test(settings.imsOrgId)) {
        throw new Error("Enter the IMS organization ID required by your deployed action.");
    }
    if (settings.oauthExpiresAt !== undefined &&
        (!Number.isSafeInteger(settings.oauthExpiresAt) || settings.oauthExpiresAt <= Date.now())) {
        throw new Error("Your Adobe session has expired. Sign in again to continue.");
    }
    if ((settings.oauthSessionId !== undefined || settings.oauthSessionExpiresAt !== undefined) &&
        (typeof settings.oauthSessionId !== "string" || !/^[A-Za-z0-9_-]{43,128}$/.test(settings.oauthSessionId) ||
            !Number.isSafeInteger(settings.oauthSessionExpiresAt) || settings.oauthSessionExpiresAt! <= Date.now())) {
        throw new Error("The remembered Adobe session is invalid or expired. Sign in again.");
    }
    return {
        workfrontHost,
        workfrontToken,
        workfrontTokenType: settings.workfrontTokenType,
        workfrontProxyUrl,
        proxyUrl,
        invocationToken,
        imsOrgId: settings.imsOrgId.trim(),
        ...(settings.oauthExpiresAt !== undefined ? { oauthExpiresAt: settings.oauthExpiresAt } : {}),
        ...(settings.oauthSessionId !== undefined ? {
            oauthSessionId: settings.oauthSessionId, oauthSessionExpiresAt: settings.oauthSessionExpiresAt
        } : {})
    };
}
