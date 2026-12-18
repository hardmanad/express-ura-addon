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

async function request(oauth: OAuth, host: string, body: object, signal?: AbortSignal, authorization?: string): Promise<OrganizationDeletionContext> {
    if (!hostSchema.safeParse(host).success) {
        throw new IntegrationError("A canonical Workfront hostname is required for organization removal.", "INVALID_WORKFRONT_HOST");
    }
    const accessToken = authorization ?? (await authenticatePanel(oauth)).access_token;
    signal?.throwIfAborted();
    let response: z.infer<typeof envelope>;
    try {
        response = await requestJson(DEFAULT_WORKFRONT_PROXY_URL, {
            method: "POST",
            headers: { "Content-Type": "application/json", Authorization: `Bearer ${accessToken}` },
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

export async function getOrganizationDeletionContext(oauth: OAuth, host: string, signal?: AbortSignal, authorization?: string) {
    return request(oauth, host, { operation: "getTenantDeletionContext", host }, signal, authorization);
}

export async function startOrganizationDeletion(oauth: OAuth, context: AdministratorDeletionContext,
    attempt: { idempotencyKey: string; revision: string }, signal?: AbortSignal, authorization?: string) {
    z.uuid().parse(attempt.idempotencyKey);
    if (!context.deletion.supported || !context.deletion.consentRequired ||
        (context.deletion.job && !context.deletion.job.retryAllowed)) {
        throw new IntegrationError("Discover the existing removal request before starting another.", "DELETION_NOT_READY");
    }
    const result = await request(oauth, context.workfrontHost, {
        operation: "startTenantDeletion", host: context.workfrontHost, imsOrgId: context.imsOrgId,
        tenantId: context.tenantId, connectionId: context.connectionId, revision: attempt.revision,
        idempotencyKey: attempt.idempotencyKey, confirmedHost: context.workfrontHost, consent: true
    }, signal, authorization);
    assertSelection(result, context);
    if (!result.disabled || !result.systemAdmin || !result.deletion.job?.automatic || result.deletion.consentRequired ||
        (context.deletion.job && result.deletion.job.jobId !== context.deletion.job.jobId)) {
        throw new IntegrationError("The removal request could not be confirmed. Refresh its status before continuing.",
            "DELETION_UNCONFIRMED", true);
    }
    return result;
}

export async function continueOrganizationDeletion(oauth: OAuth, context: AdministratorDeletionContext, signal?: AbortSignal, authorization?: string) {
    const job = context.deletion.job;
    if (!context.deletion.supported || context.deletion.consentRequired || !job || job.automatic) {
        throw new IntegrationError("Refresh the existing removal request before continuing.", "DELETION_NOT_READY");
    }
    const result = await request(oauth, context.workfrontHost, {
        operation: "continueTenantDeletion", host: context.workfrontHost, imsOrgId: context.imsOrgId,
        tenantId: context.tenantId, connectionId: context.connectionId, jobId: job.jobId, revision: context.revision
    }, signal, authorization);
    assertSelection(result, context);
    if (!result.disabled || !result.systemAdmin || result.deletion.job?.jobId !== job.jobId ||
        (result.deletion.job.status !== "complete" && !result.deletion.job.automatic)) {
        throw new IntegrationError("The removal response does not match the current request.", "INVALID_RESPONSE");
    }
    return result;
}

export function createOrganizationDeletionClient(oauth: OAuth, host: string) {
    let authorization: { token: string; expiresAt: number } | undefined;
    function accessToken() {
        if (!authorization || authorization.expiresAt <= Date.now()) {
            throw new IntegrationError("Your administrator sign-in has expired. Verify your account again before confirming removal.",
                "DELETION_SIGN_IN_REQUIRED");
        }
        return authorization.token;
    }
    async function withToken<T>(work: (token: string) => Promise<T>) {
        try { return await work(accessToken()); }
        catch (error) {
            if (error instanceof IntegrationError &&
                ["IMS_TOKEN_INVALID", "WORKFRONT_TOKEN_INVALID", "DELETION_SIGN_IN_REQUIRED"].includes(error.code)) {
                authorization = undefined;
            }
            throw error;
        }
    }
    return {
        async getContext(signal?: AbortSignal) {
            if (!authorization || authorization.expiresAt <= Date.now()) {
                const token = await authenticatePanel(oauth);
                authorization = { token: token.access_token, expiresAt: Date.now() + token.expires_in * 1000 };
            }
            const context = await withToken(token => getOrganizationDeletionContext(oauth, host, signal, token));
            if (context.disabled && context.systemAdmin && "tenantId" in context &&
                !context.deletion.consentRequired && context.deletion.job && !context.deletion.job.automatic) {
                return withToken(token => continueOrganizationDeletion(oauth, context, signal, token));
            }
            return context;
        },
        start(context: AdministratorDeletionContext, attempt: { idempotencyKey: string; revision: string }, signal?: AbortSignal) {
            return withToken(token => startOrganizationDeletion(oauth, context, attempt, signal, token));
        }
    };
}
