import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { z } from "zod";
import { DEFAULT_OAUTH_EXCHANGE_URL, type ConnectionSettings } from "../config";
import { ApprovalProxyClient } from "./approval-proxy";
import { authorizeCode, connectionFromToken, tokenSchema } from "./oauth";
import { IntegrationError, requestJson } from "./http";
import { WorkfrontClient } from "./workfront";

export async function authenticatePanel(oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">): Promise<z.infer<typeof tokenSchema>> {
    const authorization = await authorizeCode(oauth);
    const { data: token } = await requestJson(DEFAULT_OAUTH_EXCHANGE_URL, {
        method: "POST",
        headers: { "Content-Type": "application/json", Accept: "application/json" },
        body: JSON.stringify(authorization)
    }, z.object({ requestId: z.string().min(1), data: tokenSchema }));
    return token;
}

export async function connectToWorkfront(oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">): Promise<ConnectionSettings> {
    const settings = connectionFromToken(await authenticatePanel(oauth));
    await verifyOAuthConnection(settings);
    return settings;
}

export async function verifyOAuthConnection(settings: ConnectionSettings): Promise<void> {
    try {
        await new WorkfrontClient(settings).verifyConnection();
        await new ApprovalProxyClient(settings).listTemplates();
    } catch (error) {
        if (error instanceof IntegrationError &&
            ["INVOCATION_PERMISSION_DENIED", "INVOCATION_AUTH_FAILED"].includes(error.code)) {
            throw new IntegrationError(
                "Adobe sign-in completed, but the proxy rejected access. Check this credential's organization access and approved scopes, including the validator's read_organizations requirement.",
                error.code, false, error.requestId
            );
        }
        throw error;
    }
}
