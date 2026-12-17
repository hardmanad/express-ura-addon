import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import { DEFAULT_WORKFRONT_PROXY_URL } from "../config";
import { hostSchema } from "../contracts/tenancy";
import { organizationDeletionContextSchema, type AdministratorDeletionContext,
    type OrganizationDeletionContext } from "../contracts/organization-deletion";
import { authenticatePanel } from "./auth";
import { IntegrationError, requestJson } from "./http";

type OAuth = Pick<AddOnSDKAPI["app"]["oauth"], "authorize">;
type Selection = Pick<AdministratorDeletionContext, "imsOrgId" | "workfrontHost" | "tenantId" | "connectionId">;
const envelope = z.object({
    requestId: z.string().min(1),
    data: organizationDeletionContextSchema
}).strict();

function assertSelection(context: OrganizationDeletionContext, selection: Selection): void {
    if (!context.disabled || !context.systemAdmin ||
        context.imsOrgId !== selection.imsOrgId || context.workfrontHost !== selection.workfrontHost ||
        (!("removed" in context) && (context.tenantId !== selection.tenantId || context.connectionId !== selection.connectionId))) {
        throw new IntegrationError("The signed-in account or organization connection changed. Review it again before removal.",
            "DELETION_SELECTION_CHANGED");
    }
}

async function request(oauth: OAuth, host: string, body: object, signal?: AbortSignal): Promise<OrganizationDeletionContext> {
    if (!hostSchema.safeParse(host).success) {
        throw new IntegrationError("A canonical Workfront hostname is required for organization removal.", "INVALID_WORKFRONT_HOST");
    }
    const token = await authenticatePanel(oauth);
    signal?.throwIfAborted();
    let response: z.infer<typeof envelope>;
    try {
        response = await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${token.access_token}` },
            body: JSON.stringify(body), signal
        }, envelope, 55_000);
    } catch (error) {
        if (!signal?.aborted && error instanceof IntegrationError &&
            ["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code) &&
            "operation" in body && body.operation !== "getTenantDeletionContext") {
            throw new IntegrationError(
                "Removal progress could not be confirmed and may have changed. Refresh status to discover the same request before continuing.",
                error.code, true, error.requestId);
        }
        throw error;
    }
    if (response.data.disabled && response.data.workfrontHost !== host) {
        throw new IntegrationError("The removal context does not match the requested Workfront instance.", "INVALID_RESPONSE");
    }
    return response.data;
}

export async function getOrganizationDeletionContext(oauth: OAuth, host: string, signal?: AbortSignal) {
    return request(oauth, host, { operation: "getTenantDeletionContext", host }, signal);
}

export async function startOrganizationDeletion(oauth: OAuth, context: AdministratorDeletionContext,
    attempt: { idempotencyKey: string; revision: string }, signal?: AbortSignal) {
    z.uuid().parse(attempt.idempotencyKey);
    if (!context.deletion.supported || !context.deletion.consentRequired ||
        (context.deletion.job && !context.deletion.job.retryAllowed)) {
        throw new IntegrationError("Discover the existing removal request before starting another.", "DELETION_NOT_READY");
    }
    const result = await request(oauth, context.workfrontHost, {
        operation: "startTenantDeletion", host: context.workfrontHost, imsOrgId: context.imsOrgId,
        tenantId: context.tenantId, connectionId: context.connectionId, revision: attempt.revision,
        idempotencyKey: attempt.idempotencyKey, confirmedHost: context.workfrontHost, consent: true
    }, signal);
    assertSelection(result, context);
    if (!result.disabled || !result.systemAdmin || !result.deletion.job || result.deletion.consentRequired ||
        (context.deletion.job && result.deletion.job.jobId !== context.deletion.job.jobId)) {
        throw new IntegrationError("The removal request could not be confirmed. Refresh its status before continuing.",
            "DELETION_UNCONFIRMED", true);
    }
    return result;
}

export async function continueOrganizationDeletion(oauth: OAuth, context: AdministratorDeletionContext, signal?: AbortSignal) {
    const job = context.deletion.job;
    if (!context.deletion.supported || context.deletion.consentRequired || !job || !job.retryAllowed) {
        throw new IntegrationError("Refresh the existing removal request before continuing.", "DELETION_NOT_READY");
    }
    const result = await request(oauth, context.workfrontHost, {
        operation: "continueTenantDeletion", host: context.workfrontHost, imsOrgId: context.imsOrgId,
        tenantId: context.tenantId, connectionId: context.connectionId, jobId: job.jobId, revision: context.revision
    }, signal);
    assertSelection(result, context);
    if (!result.disabled || !result.systemAdmin || result.deletion.job?.jobId !== job.jobId) {
        throw new IntegrationError("The removal response does not match the current request.", "INVALID_RESPONSE");
    }
    return result;
}
