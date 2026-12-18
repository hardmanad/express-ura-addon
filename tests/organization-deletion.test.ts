import { afterEach, describe, expect, it, vi } from "vitest";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import type { AdministratorDeletionContext } from "../src/contracts/organization-deletion";
import * as auth from "../src/services/auth";
import { getOrganizationDeletionContext, startOrganizationDeletion,
    continueOrganizationDeletion, createOrganizationDeletionClient } from "../src/services/organization-deletion";

const host = "customer.my.workfront.adobe.com";
const oauth = { authorize: vi.fn() } as Pick<AddOnSDKAPI["app"]["oauth"], "authorize">;
const context: AdministratorDeletionContext = {
    disabled: true, systemAdmin: true, imsOrgId: "1".repeat(24) + "@AdobeOrg", workfrontHost: host,
    tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa",
    revision: "a".repeat(64), deletion: { supported: true, consentRequired: true, retentionDays: 30, job: null }
};
const job = { jobId: "550e8400-e29b-41d4-a716-446655440000", status: "running" as const,
    phase: "draining_work" as const, message: "Draining", blockers: [], retryAllowed: true };
const running = { ...context, deletion: { ...context.deletion, consentRequired: false, job } };
const accepted = { ...running, deletion: { ...running.deletion, job: {
    ...job, automatic: true, removeBy: "2026-12-19T16:30:00.000Z"
} } };
const terminal = {
    disabled: true, systemAdmin: true, imsOrgId: context.imsOrgId, workfrontHost: host, removed: true, reconnectAllowed: true,
    deletion: { ...running.deletion, job: { ...job, status: "complete", phase: "completed", retryAllowed: false } }
};
const response = (data: unknown) => new Response(JSON.stringify({ requestId: "test", data }),
    { headers: { "Content-Type": "application/json" } });

afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); });
function setup(data: unknown = context) {
    const authorize = vi.spyOn(auth, "authenticatePanel").mockResolvedValue({
        access_token: "synthetic-cleanup-only-token", expires_in: 3600, token_type: "Bearer"
    });
    const fetch = vi.fn().mockImplementation(async () => response(data));
    vi.stubGlobal("fetch", fetch);
    return { authorize, fetch };
}

describe("customer organization deletion client", () => {
    it("uses isolated fresh authorization without normal connection/session admission for context and each continuation", async () => {
        const { authorize, fetch } = setup();
        expect(await getOrganizationDeletionContext(oauth, host)).toEqual(context);
        const input = JSON.parse(fetch.mock.calls[0]![1].body);
        expect(input).toEqual({ operation: "getTenantDeletionContext", host });
        expect(fetch.mock.calls[0]![1].headers).toEqual({
            "Content-Type": "application/json", Authorization: "Bearer synthetic-cleanup-only-token"
        });
        expect(authorize).toHaveBeenCalledExactlyOnceWith(oauth);
        fetch.mockResolvedValueOnce(response(accepted));
        const attempt = { idempotencyKey: "550e8400-e29b-41d4-a716-446655440001", revision: context.revision };
        await startOrganizationDeletion(oauth, context, attempt);
        expect(authorize).toHaveBeenCalledTimes(2);
        expect(JSON.parse(fetch.mock.calls[1]![1].body)).toEqual({
            operation: "startTenantDeletion", host, imsOrgId: context.imsOrgId,
            tenantId: context.tenantId, connectionId: context.connectionId, ...attempt, confirmedHost: host, consent: true
        });
        fetch.mockResolvedValueOnce(response(terminal));
        expect(await continueOrganizationDeletion(oauth, running)).toEqual(terminal);
        expect(authorize).toHaveBeenCalledTimes(3);
        expect(JSON.parse(fetch.mock.calls[2]![1].body)).toEqual({
            operation: "continueTenantDeletion", host, imsOrgId: context.imsOrgId,
            tenantId: context.tenantId, connectionId: context.connectionId, jobId: job.jobId, revision: context.revision
        });
    });

    it("rejects foreign hosts, unexpected secrets and malformed role/job states rather than enabling deletion", async () => {
        for (const data of [
            { ...context, workfrontHost: "other.my.workfront.adobe.com" },
            { ...context, access_token: "must-not-be-returned" },
            { ...context, systemAdmin: "true" },
            { ...running, deletion: { ...running.deletion, job: { ...job, status: "deleted" } } },
            { ...running, deletion: { ...running.deletion, job: { ...job, status: "complete", phase: "completed" } } },
            { ...terminal, removed: false },
            { ...terminal, deletion: { ...terminal.deletion, retentionDays: 60 } },
            { ...context, systemAdmin: false }
        ]) {
            setup(data);
            await expect(getOrganizationDeletionContext(oauth, host)).rejects.toMatchObject({ code: "INVALID_RESPONSE" });
            vi.restoreAllMocks();
        }
    });

    it("does not mistake another connection or another deletion job for progress on the selected request", async () => {
        const { fetch } = setup({ ...running, connectionId: "connection-other-aaaaaaaa" });
        await expect(startOrganizationDeletion(oauth, context, {
            idempotencyKey: "550e8400-e29b-41d4-a716-446655440001", revision: context.revision
        })).rejects.toMatchObject({ code: "DELETION_SELECTION_CHANGED" });
        fetch.mockResolvedValueOnce(response({ ...running, deletion: {
            ...running.deletion, job: { ...job, jobId: "550e8400-e29b-41d4-a716-446655440002" }
        } }));
        await expect(continueOrganizationDeletion(oauth, running))
            .rejects.toMatchObject({ code: "INVALID_RESPONSE" });
    });

    it("retains uncertain mutation semantics and never automatically retries a destructive request", async () => {
        const { fetch } = setup();
        fetch.mockRejectedValueOnce(new TypeError("disconnected"));
        await expect(startOrganizationDeletion(oauth, context, {
            idempotencyKey: "550e8400-e29b-41d4-a716-446655440001", revision: context.revision
        })).rejects.toMatchObject({ code: "NETWORK_ERROR", reconciliationRequired: true });
        expect(fetch).toHaveBeenCalledTimes(1);
    });

    it("never dispatches a destructive request without an available capability or when a job already exists", async () => {
        const { fetch, authorize } = setup();
        for (const deletion of [{ ...context.deletion, supported: false }, running.deletion]) {
            await expect(startOrganizationDeletion(oauth, { ...context, deletion }, {
                idempotencyKey: "550e8400-e29b-41d4-a716-446655440001", revision: context.revision
            })).rejects.toMatchObject({ code: "DELETION_NOT_READY" });
        }
        expect(fetch).not.toHaveBeenCalled();
        expect(authorize).not.toHaveBeenCalled();
    });

    it("adopts an unclaimed job only through consented start and can schedule an already confirmed, waiting job", async () => {
        const { fetch, authorize } = setup(accepted);
        const unclaimed = { ...running, deletion: { ...running.deletion, consentRequired: true } };
        const attempt = { idempotencyKey: "550e8400-e29b-41d4-a716-446655440001", revision: context.revision };
        await expect(continueOrganizationDeletion(oauth, unclaimed)).rejects.toMatchObject({ code: "DELETION_NOT_READY" });
        expect((await startOrganizationDeletion(oauth, unclaimed, attempt)).disabled).toBe(true);
        expect(JSON.parse(fetch.mock.calls[0]![1].body).operation).toBe("startTenantDeletion");
        const locked = { ...running, deletion: { ...running.deletion, job: { ...job, retryAllowed: false } } };
        await expect(continueOrganizationDeletion(oauth, locked)).resolves.toEqual(accepted);
        expect(authorize).toHaveBeenCalledTimes(2);
        expect(fetch).toHaveBeenCalledTimes(2);
    });

    it("signs in once and reuses only that in-memory authorization for confirmation and status discovery", async () => {
        const { authorize, fetch } = setup();
        const client = createOrganizationDeletionClient(oauth, host);
        await client.getContext();
        fetch.mockImplementation(async () => response(accepted));
        expect(await client.start(context, {
            idempotencyKey: "550e8400-e29b-41d4-a716-446655440001", revision: context.revision
        })).toEqual(accepted);
        await client.getContext();
        expect(authorize).toHaveBeenCalledOnce();
        expect(fetch).toHaveBeenCalledTimes(3);
        expect(fetch.mock.calls.map(call => JSON.parse(call[1].body).operation))
            .toEqual(["getTenantDeletionContext", "startTenantDeletion", "getTenantDeletionContext"]);
        const anotherPanel = createOrganizationDeletionClient(oauth, host);
        await expect(anotherPanel.start(context, {
            idempotencyKey: "550e8400-e29b-41d4-a716-446655440001", revision: context.revision
        })).rejects.toMatchObject({ code: "DELETION_SIGN_IN_REQUIRED" });
        expect(authorize).toHaveBeenCalledOnce();
    });

    it("automatically queues an already confirmed legacy removal after verification with no extra prompt or sign-in", async () => {
        const { authorize, fetch } = setup();
        fetch.mockImplementationOnce(async () => response({
            ...running, deletion: { ...running.deletion, job: { ...job, retryAllowed: false } }
        })).mockImplementation(async () => response(accepted));
        const client = createOrganizationDeletionClient(oauth, host);
        expect(await client.getContext()).toEqual(accepted);
        await client.getContext();
        expect(authorize).toHaveBeenCalledOnce();
        expect(fetch.mock.calls.map(call => JSON.parse(call[1].body).operation))
            .toEqual(["getTenantDeletionContext", "continueTenantDeletion", "getTenantDeletionContext"]);
    });
});
