import type { z } from "zod";
import type { ConnectionSettings } from "../config";
import { IntegrationError, requestJson } from "./http";
import { ensureSessionAccess } from "./session";

export async function requestProxy<T>(
    settings: ConnectionSettings,
    url: string,
    body: object,
    schema: z.ZodType<T>,
    options: { signal?: AbortSignal; workfrontToken?: boolean; timeoutMs?: number } = {}
): Promise<T> {
    settings = await ensureSessionAccess(settings);
    if (settings.oauthExpiresAt !== undefined && settings.oauthExpiresAt <= Date.now()) {
        return Promise.reject(new IntegrationError(
            "Your Adobe session has expired. Sign in again to continue.", "AUTHENTICATION_EXPIRED"
        ));
    }
    return requestJson(url, {
        method: "POST",
        headers: {
            "Content-Type": "application/json",
            Authorization: `Bearer ${settings.invocationToken}`,
            "x-gw-ims-org-id": settings.imsOrgId,
            ...(options.workfrontToken === false ? {} : { "X-Workfront-Access-Token": settings.workfrontToken })
        },
        body: JSON.stringify(body),
        signal: options.signal
    }, schema, options.timeoutMs);
}
