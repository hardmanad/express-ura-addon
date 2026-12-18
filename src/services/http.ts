import { z } from "zod";

export class IntegrationError extends Error {
    constructor(
        message: string,
        readonly code: string,
        readonly reconciliationRequired = false,
        readonly requestId?: string,
        readonly jobId?: string,
        readonly status?: number
    ) {
        super(message);
        this.name = "IntegrationError";
    }
}

const errorEnvelope = z.object({
    requestId: z.string().optional(),
    error: z.object({
        code: z.string(),
        message: z.string(),
        jobId: z.string().min(1).optional(),
        reconciliationRequired: z.boolean().optional()
    })
});

export async function requestResponse(url: string, init: RequestInit, timeoutMs = 30_000): Promise<Response> {
    try {
        return await fetch(url, {
            ...init,
            credentials: "omit",
            redirect: "error",
            signal: init.signal
                ? AbortSignal.any([init.signal, AbortSignal.timeout(timeoutMs)])
                : AbortSignal.timeout(timeoutMs)
        });
    } catch (error) {
        if (init.signal?.aborted) throw error;
        throw new IntegrationError(
            "The request could not complete. Check the connection, endpoint, and CORS configuration.",
            "NETWORK_ERROR"
        );
    }
}

export async function requestJson<T>(
    url: string,
    init: RequestInit,
    schema: z.ZodType<T>,
    timeoutMs?: number
): Promise<T> {
    const response = await requestResponse(url, init, timeoutMs);
    let body: unknown;
    try {
        body = await response.json();
    } catch {
        throw new IntegrationError("The service returned a non-JSON response.", "INVALID_RESPONSE");
    }
    if (!response.ok) {
        const parsed = errorEnvelope.safeParse(body);
        if (parsed.success) {
            throw new IntegrationError(
                parsed.data.error.message,
                parsed.data.error.code,
                parsed.data.error.reconciliationRequired,
                parsed.data.requestId,
                parsed.data.error.jobId,
                response.status
            );
        }
        throw new IntegrationError(
            `The service rejected the request (HTTP ${response.status}).`,
            `HTTP_${response.status}`, false, undefined, undefined, response.status
        );
    }
    const parsed = schema.safeParse(body);
    if (!parsed.success) {
        throw new IntegrationError("The service response does not match the integration contract.", "INVALID_RESPONSE");
    }
    return parsed.data;
}

export function errorMessage(error: unknown): string {
    return error instanceof Error ? error.message : "An unexpected integration error occurred.";
}
