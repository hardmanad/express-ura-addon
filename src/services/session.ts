import type { AddOnSDKAPI, ClientStorage } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import { OAUTH_SCOPES, OAUTH_SESSION_URL, OAUTH_WEB_CLIENT_ID, validateConnection, type ConnectionSettings } from "../config";
import { authorizeCode, connectionFromToken, tokenSchema } from "./oauth";
import { verifyOAuthConnection } from "./auth";
import { errorMessage, IntegrationError, requestJson } from "./http";

const STORAGE_KEY = "workfront.oauthSession.v1";
const savedSessionSchema = z.object({
    sessionId: z.string().regex(/^[A-Za-z0-9_-]{43,128}$/),
    sessionExpiresAt: z.number().int().positive(),
    clientId: z.literal(OAUTH_WEB_CLIENT_ID)
}).strict();
const sessionResponseSchema = tokenSchema.extend({
    sessionId: savedSessionSchema.shape.sessionId,
    sessionExpiresAt: savedSessionSchema.shape.sessionExpiresAt
});
const connections = new Map<string, ConnectionSettings>();
const inFlight = new Map<string, Promise<ConnectionSettings>>();

async function sessionRequest<T>(body: object, schema: z.ZodType<T>): Promise<T> {
    const response = await requestJson(OAUTH_SESSION_URL, {
        method: "POST", headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(body)
    }, z.object({ requestId: z.string().min(1), data: schema }));
    return response.data;
}

async function requestAccess(body: object): Promise<ConnectionSettings> {
    const started = Date.now();
    const data = await sessionRequest(body, sessionResponseSchema);
    if (data.sessionExpiresAt > Date.now() + 30 * 24 * 60 * 60 * 1000 + 60_000) {
        throw new IntegrationError("The server returned an invalid session lifetime.", "INVALID_RESPONSE");
    }
    const settings = validateConnection({
        ...connectionFromToken(data, started),
        oauthSessionId: data.sessionId, oauthSessionExpiresAt: data.sessionExpiresAt
    });
    connections.set(data.sessionId, settings);
    return settings;
}

async function revokeSession(sessionId: string): Promise<void> {
    connections.delete(sessionId);
    await sessionRequest({ operation: "disconnect", sessionId }, z.object({ disconnected: z.literal(true) }));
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
    const request = requestAccess({ operation: "resume", sessionId }).then(value => {
        if (value.oauthSessionId !== sessionId || value.oauthSessionExpiresAt !== settings.oauthSessionExpiresAt) {
            connections.delete(value.oauthSessionId!);
            throw new IntegrationError("The server returned a different remembered session.", "INVALID_RESPONSE");
        }
        return value;
    }).finally(() => { inFlight.delete(sessionId); });
    inFlight.set(sessionId, request);
    return request;
}

export async function disconnectRememberedSession(storage: ClientStorage, settings?: ConnectionSettings): Promise<void> {
    const raw = await storage.getItem(STORAGE_KEY);
    const saved = raw === undefined ? undefined : savedSessionSchema.parse(raw);
    const id = settings?.oauthSessionId ?? saved?.sessionId;
    if (id) await revokeSession(id);
    await storage.removeItem(STORAGE_KEY);
}
