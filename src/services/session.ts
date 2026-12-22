import type { AddOnSDKAPI, ClientStorage } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import {
    DEFAULT_APPROVAL_PROXY_URL, DEFAULT_WORKFRONT_PROXY_URL, OAUTH_SCOPES, OAUTH_SESSION_URL,
    OAUTH_SESSION_STORAGE_KEY, OAUTH_WEB_CLIENT_ID, SERVICE_MODE, DEFAULT_WORKFRONT_HOST, DEFAULT_IMS_ORG_ID,
    validateConnection, type ConnectionSettings
} from "../config";
import { hostSchema, tenantConnectionSchema } from "../contracts/tenancy";
import { authorizeCode, connectionFromToken, tokenSchema } from "./oauth";
import { verifyOAuthConnection } from "./auth";
import { errorMessage, IntegrationError, requestJson } from "./http";

const STORAGE_KEY = OAUTH_SESSION_STORAGE_KEY;
const LAST_TENANT_KEY = `${STORAGE_KEY}.tenant.lastHost.v1`;
const savedSessionSchema = z.object({
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
    sessionExpiresAt: z.number().int().positive(),
    clientId: z.literal(OAUTH_WEB_CLIENT_ID)
}).strict();
const sessionResponseSchema = tokenSchema.extend({
    sessionId: savedSessionSchema.shape.sessionId,
    sessionExpiresAt: savedSessionSchema.shape.sessionExpiresAt,
    connection: tenantConnectionSchema.optional()
});
const savedTenantSchema = savedSessionSchema.extend({
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{43}$/),
    workfrontHost: hostSchema,
    imsOrgId: tenantConnectionSchema.shape.imsOrgId,
    tenantId: tenantConnectionSchema.shape.tenantId,
    connectionId: tenantConnectionSchema.shape.connectionId
}).strict();
type SavedTenant = z.infer<typeof savedTenantSchema>;
const connections = new Map<string, ConnectionSettings>();
const inFlight = new Map<string, Promise<ConnectionSettings>>();

async function sessionRequest<T>(body: object, schema: z.ZodType<T>, timeoutMs?: number): Promise<T> {
    const response = await requestJson(OAUTH_SESSION_URL, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body)
    }, z.object({ requestId: z.string().min(1), data: schema }), timeoutMs);
    return response.data;
}

function tenantStorageKey(host: string): string {
    if (!hostSchema.safeParse(host).success) {
        throw new IntegrationError("A canonical registered Workfront hostname is required.", "INVALID_WORKFRONT_HOST");
    }
    return `${STORAGE_KEY}.tenant.v2.${host}`;
}

function sameTenant(settings: ConnectionSettings, expected: Pick<SavedTenant, "workfrontHost" | "imsOrgId" | "tenantId" | "connectionId">): boolean {
    return settings.workfrontHost === expected.workfrontHost && settings.imsOrgId === expected.imsOrgId &&
        settings.tenantConnection?.tenantId === expected.tenantId && settings.tenantConnection?.connectionId === expected.connectionId;
}

async function requestAccess(body: object, host?: string, timeoutMs?: number,
    expectedMode: "singleTenant" | "multiTenant" = "multiTenant"): Promise<ConnectionSettings> {
    const started = Date.now();
    const data = await sessionRequest(body, sessionResponseSchema, timeoutMs);
    if (data.sessionExpiresAt > Date.now() + 30 * 24 * 60 * 60 * 1000 + 60_000) {
        throw new IntegrationError("The server returned an invalid session lifetime.", "INVALID_RESPONSE");
    }
    const connection = data.connection;
    if (host ? !connection || connection.workfrontHost !== host : connection !== undefined) {
        throw new IntegrationError("The session response does not match the requested connection.", "INVALID_RESPONSE");
    }
    if (connection && (connection.serviceMode !== expectedMode ||
        (expectedMode === "singleTenant" && connection.imsOrgId !== DEFAULT_IMS_ORG_ID))) {
        throw new IntegrationError("The backend mode or organization does not match this add-on deployment.", "DEPLOYMENT_MISMATCH");
    }
    const settings = validateConnection({
        ...(expectedMode === "singleTenant" && connection ? { serviceMode: "singleTenant" as const } : {}),
        ...(connection ? {
            workfrontHost: connection.workfrontHost, imsOrgId: connection.imsOrgId,
            workfrontProxyUrl: DEFAULT_WORKFRONT_PROXY_URL, proxyUrl: DEFAULT_APPROVAL_PROXY_URL,
            workfrontToken: data.access_token, invocationToken: data.access_token, workfrontTokenType: "Bearer" as const,
            oauthExpiresAt: started + data.expires_in * 1000,
            tenantConnection: { tenantId: connection.tenantId, connectionId: connection.connectionId }
        } : connectionFromToken(data, started)),
        oauthSessionId: data.sessionId, oauthSessionExpiresAt: data.sessionExpiresAt
    });
    connections.set(data.sessionId, settings);
    return settings;
}

async function revokeSession(sessionId: string, host?: string, fixed = false): Promise<void> {
    connections.delete(sessionId);
    await sessionRequest({ operation: fixed ? "disconnectFixed" : host ? "disconnectTenant" : "disconnect", sessionId,
        ...(host && !fixed ? { host } : {}) }, z.object({ disconnected: z.literal(true) }));
}

export async function startRememberedSession(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, storage: ClientStorage
): Promise<ConnectionSettings> {
    const code = await authorizeCode(oauth, OAUTH_WEB_CLIENT_ID, `${OAUTH_SCOPES} offline_access`);
    const settings = await requestAccess({ operation: "exchange", ...code });
    const sessionId = settings.oauthSessionId!;
    try {
        await verifyOAuthConnection(settings);
        await storage.setItem(STORAGE_KEY, {
            sessionId, sessionExpiresAt: settings.oauthSessionExpiresAt!, clientId: OAUTH_WEB_CLIENT_ID
        });
    } catch (error) {
        const cleanup = await Promise.allSettled([revokeSession(sessionId), storage.removeItem(STORAGE_KEY)]);
        const failed = cleanup.some(result => result.status === "rejected");
        throw new IntegrationError(`${errorMessage(error)}${failed ?
            " Session cleanup could not be confirmed; use Disconnect before connecting again." : ""}`, "OAUTH_CONNECTION_FAILED");
    }
    return settings;
}

export async function restoreRememberedSession(storage: ClientStorage): Promise<ConnectionSettings | null> {
    if (SERVICE_MODE === "multiTenant") return null;
    const raw = await storage.getItem(STORAGE_KEY);
    if (raw === undefined) return null;
    const saved = savedSessionSchema.safeParse(raw);
    if (!saved.success) {
        await storage.removeItem(STORAGE_KEY);
        throw new IntegrationError("The saved connection was invalid and has been cleared. Sign in again.", "SESSION_INVALID");
    }
    if (saved.data.sessionExpiresAt <= Date.now()) {
        await storage.removeItem(STORAGE_KEY);
        throw new IntegrationError("Your remembered connection expired. Sign in again.", "SESSION_EXPIRED");
    }
    const settings = await requestAccess({ operation: "resume", sessionId: saved.data.sessionId });
    if (settings.oauthSessionId !== saved.data.sessionId || settings.oauthSessionExpiresAt !== saved.data.sessionExpiresAt) {
        connections.delete(settings.oauthSessionId!);
        throw new IntegrationError("The server returned a different remembered session.", "INVALID_RESPONSE");
    }
    await verifyOAuthConnection(settings);
    return settings;
}

export async function ensureSessionAccess(settings: ConnectionSettings): Promise<ConnectionSettings> {
    const sessionId = settings.oauthSessionId;
    if (!sessionId) return settings;
    if (!settings.oauthSessionExpiresAt || settings.oauthSessionExpiresAt <= Date.now()) {
        throw new IntegrationError("Your remembered connection expired. Disconnect and sign in again.", "SESSION_EXPIRED");
    }
    const current = connections.get(sessionId) ?? settings;
    if (current.oauthExpiresAt && current.oauthExpiresAt > Date.now() + 60_000) return current;
    const existing = inFlight.get(sessionId);
    if (existing) return existing;
    const host = settings.tenantConnection ? settings.workfrontHost : undefined;
    const fixed = settings.serviceMode === "singleTenant";
    const request = requestAccess({ operation: fixed ? "resumeFixed" : host ? "resumeTenant" : "resume", sessionId,
        ...(host && !fixed ? { host } : {}) }, host, undefined, fixed ? "singleTenant" : "multiTenant").then(value => {
        if (value.oauthSessionId !== sessionId || value.oauthSessionExpiresAt !== settings.oauthSessionExpiresAt ||
            (settings.tenantConnection && !sameTenant(value, {
                workfrontHost: settings.workfrontHost, imsOrgId: settings.imsOrgId, ...settings.tenantConnection
            }))) {
            connections.delete(value.oauthSessionId!);
            throw new IntegrationError("The server returned a different remembered session.", "INVALID_RESPONSE");
        }
        return value;
    }).finally(() => { inFlight.delete(sessionId); });
    inFlight.set(sessionId, request);
    return request;
}

const FIXED_STORAGE_KEY = `${STORAGE_KEY}.fixed.v1`;

function requireFixedDeployment() {
    if (SERVICE_MODE !== "singleTenant") {
        throw new IntegrationError("Fixed-instance sign-in requires a self-hosted deployment.", "DEPLOYMENT_MISMATCH");
    }
}

export async function startRememberedFixedSession(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, storage: ClientStorage,
    options: { setupInstallation?: boolean } = {}
): Promise<ConnectionSettings> {
    requireFixedDeployment();
    await disconnectRememberedFixedSession(storage);
    const code = await authorizeCode(oauth, OAUTH_WEB_CLIENT_ID, `${OAUTH_SCOPES} offline_access`);
    const settings = await requestAccess({
        operation: options.setupInstallation ? "setupFixed" : "exchangeFixed", ...code
    }, DEFAULT_WORKFRONT_HOST, options.setupInstallation ? 150_000 : undefined, "singleTenant");
    const saved = savedTenantSchema.parse({
        sessionId: settings.oauthSessionId, sessionExpiresAt: settings.oauthSessionExpiresAt,
        clientId: OAUTH_WEB_CLIENT_ID, workfrontHost: settings.workfrontHost,
        imsOrgId: settings.imsOrgId, ...settings.tenantConnection
    });
    try {
        await storage.setItem(FIXED_STORAGE_KEY, saved);
    } catch (error) {
        const cleanup = await Promise.allSettled([
            revokeSession(saved.sessionId, undefined, true), storage.removeItem(FIXED_STORAGE_KEY)
        ]);
        throw new IntegrationError(`${errorMessage(error)}${cleanup.some(result => result.status === "rejected")
            ? " Session cleanup was not confirmed. Use Disconnect before signing in again." : ""}`, "OAUTH_CONNECTION_FAILED");
    }
    return settings;
}

export async function restoreRememberedFixedSession(storage: ClientStorage): Promise<ConnectionSettings | null> {
    requireFixedDeployment();
    const raw = await storage.getItem(FIXED_STORAGE_KEY);
    if (raw === undefined) return null;
    const saved = savedTenantSchema.safeParse(raw);
    if (!saved.success || saved.data.workfrontHost !== DEFAULT_WORKFRONT_HOST || saved.data.imsOrgId !== DEFAULT_IMS_ORG_ID) {
        throw new IntegrationError("The saved connection does not match this fixed installation. Forget it and sign in again.", "SESSION_INVALID");
    }
    if (saved.data.sessionExpiresAt <= Date.now()) {
        await storage.removeItem(FIXED_STORAGE_KEY);
        throw new IntegrationError("Your remembered connection expired. Sign in again.", "SESSION_EXPIRED");
    }
    const settings = await requestAccess({ operation: "resumeFixed", sessionId: saved.data.sessionId },
        DEFAULT_WORKFRONT_HOST, undefined, "singleTenant");
    if (settings.oauthSessionId !== saved.data.sessionId || settings.oauthSessionExpiresAt !== saved.data.sessionExpiresAt ||
        !sameTenant(settings, saved.data)) {
        connections.delete(settings.oauthSessionId!);
        throw new IntegrationError("The backend returned a different fixed connection.", "INVALID_RESPONSE");
    }
    return settings;
}

export async function disconnectRememberedFixedSession(storage: ClientStorage, settings?: ConnectionSettings): Promise<void> {
    requireFixedDeployment();
    const raw = await storage.getItem(FIXED_STORAGE_KEY);
    const saved = raw === undefined ? undefined : savedTenantSchema.safeParse(raw);
    if (saved && !saved.success) {
        await storage.removeItem(FIXED_STORAGE_KEY);
        throw new IntegrationError("The invalid browser reference was cleared, but its server session could not be identified.", "SESSION_INVALID");
    }
    if (settings && (settings.serviceMode !== "singleTenant" || settings.workfrontHost !== DEFAULT_WORKFRONT_HOST ||
        settings.imsOrgId !== DEFAULT_IMS_ORG_ID)) {
        throw new IntegrationError("Disconnect the matching fixed installation.", "DEPLOYMENT_MISMATCH");
    }
    const id = settings?.oauthSessionId ?? (saved?.success ? saved.data.sessionId : undefined);
    if (id) await revokeSession(id, undefined, true);
    await storage.removeItem(FIXED_STORAGE_KEY);
}

export async function disconnectRememberedSession(storage: ClientStorage, settings?: ConnectionSettings): Promise<void> {
    const raw = await storage.getItem(STORAGE_KEY);
    const saved = raw === undefined ? undefined : savedSessionSchema.parse(raw);
    const id = settings?.oauthSessionId ?? saved?.sessionId;
    if (id) await revokeSession(id);
    await storage.removeItem(STORAGE_KEY);
}

export async function startRememberedTenantSession(
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">, storage: ClientStorage, host: string,
    options: { setupOrganization?: boolean } = {}
): Promise<ConnectionSettings> {
    const key = tenantStorageKey(host);
    await disconnectRememberedTenantSession(storage, host);
    const code = await authorizeCode(oauth, OAUTH_WEB_CLIENT_ID, `${OAUTH_SCOPES} offline_access`);
    const settings = await requestAccess({
        operation: options.setupOrganization ? "setupTenant" : "exchangeTenant", host, ...code
    }, host, options.setupOrganization ? 150_000 : undefined);
    const saved = savedTenantSchema.parse({
        sessionId: settings.oauthSessionId, sessionExpiresAt: settings.oauthSessionExpiresAt,
        clientId: OAUTH_WEB_CLIENT_ID, workfrontHost: settings.workfrontHost,
        imsOrgId: settings.imsOrgId, ...settings.tenantConnection
    });
    try {
        await storage.setItem(key, saved);
        await storage.setItem(LAST_TENANT_KEY, host);
    } catch (error) {
        const cleanup = await Promise.allSettled([revokeSession(saved.sessionId, host), storage.removeItem(key)]);
        throw new IntegrationError(`${errorMessage(error)}${cleanup.some(result => result.status === "rejected") ?
            " Session cleanup could not be confirmed. Sign in again to retry." : ""}`, "OAUTH_CONNECTION_FAILED");
    }
    return settings;
}

export async function rememberedTenantHost(storage: ClientStorage): Promise<string | null | undefined> {
    const active = await storage.getItem(LAST_TENANT_KEY);
    // An explicit empty selection prevents legacy discovery from switching accounts.
    if (active === false) return null;
    if (active !== undefined) {
        const parsed = hostSchema.safeParse(active);
        if (!parsed.success) throw new IntegrationError("The saved Workfront address is invalid. Sign in again.", "SESSION_INVALID");
        return parsed.data;
    }
    // Older builds saved per-instance sessions without recording the last used instance.
    const prefix = `${STORAGE_KEY}.tenant.v2.`;
    const hosts = (await storage.keys()).filter(key => key.startsWith(prefix))
        .map(key => key.slice(prefix.length)).filter(host => hostSchema.safeParse(host).success);
    if (hosts.length !== 1) return undefined;
    await storage.setItem(LAST_TENANT_KEY, hosts[0]!);
    return hosts[0];
}

export async function restoreRememberedTenantSession(
    storage: ClientStorage, host: string
): Promise<ConnectionSettings | null> {
    const key = tenantStorageKey(host);
    const raw = await storage.getItem(key);
    if (raw === undefined) return null;
    const saved = savedTenantSchema.safeParse(raw);
    if (!saved.success || saved.data.workfrontHost !== host) {
        throw new IntegrationError("Your saved Workfront connection is no longer available. Please sign in again.", "SESSION_INVALID");
    }
    if (saved.data.sessionExpiresAt <= Date.now()) {
        await storage.removeItem(key);
        throw new IntegrationError("It's time to sign in again. Your remembered Workfront connection has reached its 30-day limit.", "SESSION_EXPIRED");
    }
    const settings = await requestAccess({ operation: "resumeTenant", host, sessionId: saved.data.sessionId }, host);
    if (settings.oauthSessionId !== saved.data.sessionId || settings.oauthSessionExpiresAt !== saved.data.sessionExpiresAt ||
        !sameTenant(settings, saved.data)) {
        connections.delete(settings.oauthSessionId!);
        throw new IntegrationError("The server returned a different remembered tenant connection.", "INVALID_RESPONSE");
    }
    return settings;
}

export async function disconnectRememberedTenantSession(
    storage: ClientStorage, host: string, settings?: ConnectionSettings
): Promise<void> {
    const key = tenantStorageKey(host);
    const raw = await storage.getItem(key);
    if (settings && (settings.workfrontHost !== host || !settings.tenantConnection)) {
        throw new IntegrationError("Disconnect the matching registered-instance account.", "SESSION_INVALID");
    }

    const saved = raw === undefined ? undefined : z.object({ sessionId: savedTenantSchema.shape.sessionId }).safeParse(raw);
    const ids = new Set([settings?.oauthSessionId, saved?.success ? saved.data.sessionId : undefined]);
    for (const id of ids) if (id) await revokeSession(id, host);
    await storage.removeItem(key);
    // Keep the address after disconnect so discovery cannot switch to another saved account.
    if (saved && !saved.success) {
        throw new IntegrationError(
            "The invalid browser reference was cleared, but its server session could not be identified for revocation. Sign in again.",
            "SESSION_INVALID"
        );
    }
}

export async function forgetTenantBrowserReference(storage: ClientStorage, host: string): Promise<void> {
    const key = tenantStorageKey(host);
    const raw = await storage.getItem(key);
    const saved = savedTenantSchema.safeParse(raw);
    if (saved.success) connections.delete(saved.data.sessionId);
    await storage.removeItem(key);
    const active = await storage.getItem(LAST_TENANT_KEY);
    if (active === host || active === undefined || active === null) await storage.setItem(LAST_TENANT_KEY, false);
}
