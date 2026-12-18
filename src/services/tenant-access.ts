import type { ConnectionSettings } from "../config";
import { IntegrationError } from "./http";

type Listener = (settings: ConnectionSettings) => void;
const listeners = new Set<Listener>();

export function isOrganizationDisabled(error: unknown): boolean {
    return error instanceof IntegrationError && error.code === "TENANT_CONNECTION_SUSPENDED";
}

export function isTenantNotConfigured(error: unknown): boolean {
    return error instanceof IntegrationError && error.code === "TENANT_NOT_CONFIGURED";
}

export function reportDisabledOrganization(error: unknown, settings: ConnectionSettings): void {
    if (settings.tenantConnection && isOrganizationDisabled(error)) {
        for (const listener of listeners) listener(settings);
    }
}

export function onOrganizationDisabled(listener: Listener): () => void {
    listeners.add(listener);
    return () => { listeners.delete(listener); };
}
