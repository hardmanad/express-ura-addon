import defaultDeployment from "./deployment.defaults.json";

export const DEVELOPER_TOOLS_ENABLED = typeof __ADDON_DEVTOOLS__ === "undefined" || __ADDON_DEVTOOLS__;
const deployment = typeof __ADDON_DEPLOYMENT__ === "undefined" ? defaultDeployment : __ADDON_DEPLOYMENT__;
export const SERVICE_MODE = deployment.serviceMode;

export const DEFAULT_PROXY_BASE_URL = deployment.proxyBaseUrl;
export const DEFAULT_WORKFRONT_HOST = deployment.workfrontHost;
export const DEFAULT_APPROVAL_PROXY_URL = `${DEFAULT_PROXY_BASE_URL}/approval-proxy`;
export const DEFAULT_WORKFRONT_PROXY_URL = `${DEFAULT_PROXY_BASE_URL}/workfront-proxy`;
export const DEFAULT_OAUTH_EXCHANGE_URL = `${DEFAULT_PROXY_BASE_URL}/oauth-code-exchange`;
export const DEFAULT_IMS_ORG_ID = deployment.imsOrgId;
export const OAUTH_CLIENT_ID = deployment.spaClientId;
export const OAUTH_SCOPES = "openid profile additional_info.projectedProductContext additional_info.roles";
export const OAUTH_WEB_CLIENT_ID = deployment.webClientId;
export const OAUTH_SESSION_URL = `${DEFAULT_PROXY_BASE_URL}/oauth-session`;
export const OAUTH_SESSION_STORAGE_KEY = deployment.sessionStorageKey;
export const FRAME_POLL_INTERVAL_MS = 2500;
export const FRAME_POLL_TIMEOUT_MS = 120_000;
export const UPLOAD_POLL_INTERVAL_MS = 2000;
export const UPLOAD_POLL_TIMEOUT_MS = 12 * 60_000;

export interface ConnectionSettings {
    serviceMode?: "singleTenant" | "multiTenant";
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
    tenantConnection?: { tenantId: string; connectionId: string };
}

export function validateConnection(settings: ConnectionSettings): ConnectionSettings {
    if (settings.serviceMode !== undefined && !["singleTenant", "multiTenant"].includes(settings.serviceMode)) {
        throw new Error("The connection service mode is invalid.");
    }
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
    if (settings.tenantConnection !== undefined && (!settings.oauthSessionId ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(settings.tenantConnection.tenantId) ||
        !/^[A-Za-z0-9_-]{16,128}$/.test(settings.tenantConnection.connectionId))) {
        throw new Error("The remembered tenant connection is invalid. Sign in again.");
    }
    return {
        ...(settings.serviceMode ? { serviceMode: settings.serviceMode } : {}),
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
        } : {}),
        ...(settings.tenantConnection ? { tenantConnection: { ...settings.tenantConnection } } : {})
    };
}
