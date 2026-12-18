import { afterEach, expect, it, vi } from "vitest";
import { IntegrationError } from "../src/services/http";
import { startTiming, time } from "../src/services/timing";

afterEach(() => vi.restoreAllMocks());

it("measures awaited frontend work, correlates server requests, and never logs payloads or credentials", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    let now = 100;
    vi.spyOn(performance, "now").mockImplementation(() => now);
    const requestId = "12345678-1234-4234-8234-123456789abc";
    const result = { requestId, data: { fileName: "private-title.jpg", token: "secret" } };
    expect(await time("proxy.roundtrip", async () => {
        await Promise.resolve();
        now = 450;
        return result;
    }, { operation: "prepareUpload", fileName: "private-title.jpg", token: "secret", sizeBytes: 123 })).toBe(result);
    const record = JSON.parse(debug.mock.calls[0]![0]);
    expect(record).toMatchObject({
        event: "performance.timing", source: "frontend", stage: "proxy.roundtrip",
        requestId, operation: "prepareUpload", sizeBytes: 123, durationMs: 350, outcome: "success"
    });
    expect(JSON.stringify(debug.mock.calls)).not.toMatch(/secret|private-title/);
});

it("preserves failures and records only their safe codes and request IDs", async () => {
    const debug = vi.spyOn(console, "debug").mockImplementation(() => {});
    const error = new IntegrationError("secret response", "UPLOAD_STATUS_UNCONFIRMED", true,
        "12345678-1234-4234-8234-123456789abc");
    await expect(time("upload.poll-until-complete", async () => { throw error; })).rejects.toBe(error);
    expect(JSON.parse(debug.mock.calls[0]![0])).toMatchObject({
        outcome: "error", code: error.code, requestId: error.requestId
    });
    startTiming("submission.total")("incomplete");
    expect(JSON.parse(debug.mock.calls[1]![0])).toMatchObject({ outcome: "incomplete" });
    expect(JSON.stringify(debug.mock.calls)).not.toContain("secret");
});
