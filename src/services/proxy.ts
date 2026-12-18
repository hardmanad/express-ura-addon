import type { z } from "zod";
import type { ConnectionSettings } from "../config";
import { IntegrationError, requestJson } from "./http";
import { ensureSessionAccess } from "./session";
import { reportDisabledOrganization } from "./tenant-access";
import { time, timingFields } from "./timing";

export function assertTenantBinding(settings: ConnectionSettings,
    data: { tenantId: string; connectionId: string; workfrontHost: string; imsOrgId: string }) {
    if (!settings.tenantConnection || data.tenantId !== settings.tenantConnection.tenantId ||
        data.connectionId !== settings.tenantConnection.connectionId ||
        data.workfrontHost !== settings.workfrontHost || data.imsOrgId !== settings.imsOrgId) {
        throw new IntegrationError("The response does not match this registered account.", "INVALID_RESPONSE");
    }
}

export async function requestProxy<T>(
    settings: ConnectionSettings,
    url: string,
    body: object,
    schema: z.ZodType<T>,
    options: { signal?: AbortSignal; workfrontToken?: boolean; timeoutMs?: number } = {}
): Promise<T> {
    const timing = timingFields(body);
    return time("proxy.total", async () => {
        try {
            settings = await time("session.access", () => ensureSessionAccess(settings), timing);
            if (settings.oauthExpiresAt !== undefined && settings.oauthExpiresAt <= Date.now()) {
                throw new IntegrationError(
                    "Your Adobe session has expired. Sign in again to continue.", "AUTHENTICATION_EXPIRED"
                );
            }
            return await time("proxy.roundtrip", () => requestJson(url, {
                method: "POST",
                headers: {
                    "Content-Type": "application/json",
                    Authorization: `Bearer ${settings.invocationToken}`,
                    "x-gw-ims-org-id": settings.imsOrgId,
                    ...(options.workfrontToken === false ? {} : { "X-Workfront-Access-Token": settings.workfrontToken })
                },
                body: JSON.stringify(body),
                signal: options.signal
            }, schema, options.timeoutMs), timing);
        } catch (error) {
            reportDisabledOrganization(error, settings);
            throw error;
        }
    }, timing);
}
