import { IntegrationError } from "./http";

const identifiers = new Set(["requestId", "submissionId", "uploadId", "transferId", "jobId", "operationId", "groupId"]);
const labels = new Set(["operation", "format", "scope"]);
const counts = new Set(["sizeBytes", "fileCount"]);

export function timingFields(input: object): Record<string, string | number> {
    return Object.fromEntries(Object.entries(input).filter(([key, value]) =>
        typeof value === "string" && (identifiers.has(key) && /^(?:[a-f0-9]{32}|[a-f0-9-]{36})$/i.test(value) ||
            labels.has(key) && /^[a-zA-Z][a-zA-Z0-9_.-]{0,79}$/.test(value)) ||
        counts.has(key) && Number.isSafeInteger(value) && value >= 0));
}

export function startTiming(stage: string, fields: object = {}) {
    const started = performance.now();
    const startedAt = new Date().toISOString();
    return (outcome: "success" | "error" | "incomplete", error?: unknown, completedFields: object = {}) => {
        console.debug(JSON.stringify({
            event: "performance.timing", source: "frontend", stage, startedAt,
            ...timingFields(fields), ...timingFields(completedFields),
            durationMs: Math.round((performance.now() - started) * 100) / 100, outcome,
            ...(outcome === "error" ? {
                code: error instanceof IntegrationError && /^[A-Z][A-Z0-9_]{0,79}$/.test(error.code)
                    ? error.code : "UNEXPECTED_ERROR",
                ...timingFields(error instanceof IntegrationError ? { requestId: error.requestId } : {})
            } : {})
        }));
    };
}

export async function time<T>(stage: string, work: () => T | Promise<T>, fields: object = {}): Promise<T> {
    const finish = startTiming(stage, fields);
    try {
        const result = await work();
        finish("success", undefined, typeof result === "object" && result !== null && "requestId" in result
            ? { requestId: result.requestId } : {});
        return result;
    } catch (error) {
        finish("error", error);
        throw error;
    }
}
