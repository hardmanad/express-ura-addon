import React, { useState } from "react";
import { Button } from "@swc-react/button";
import type { AddOnSDKAPI, ClientStorage } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import type { ConnectionSettings } from "../config";
import {
    connectRegisteredTenant, connectTenantOrganization, workfrontHostFromSubdomain, WORKFRONT_PRODUCTION_SUFFIX,
    type TenantSetupReport, type TenantConnectionReport, type TenantSubscriptionReport
} from "../services/tenant-setup";
import { startRememberedTenantSession, disconnectRememberedTenantSession, forgetTenantBrowserReference } from "../services/session";
import { errorMessage, IntegrationError } from "../services/http";
import type { ApprovalTemplate, TemplateSummary } from "../contracts/approvals";
import LoadingIndicator from "./LoadingIndicator";
import { isOrganizationDisabled, isTenantNotConfigured } from "../services/tenant-access";

export function TenantSetupFailure({ error }: { error: unknown }) {
    const code = error instanceof IntegrationError && /^[A-Z][A-Z0-9_]{0,63}$/.test(error.code) ? error.code : undefined;
    const requestId = error instanceof IntegrationError &&
        /^[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}$/i.test(error.requestId ?? '') ? error.requestId : undefined;
    return <p role="alert" className="error">
        {errorMessage(error)}
        {code && <span className="hint"> Code: {code}.</span>}
        {requestId && <span className="hint"> Request: {requestId}.</span>}
    </p>;
}

export function TenantSetupResults({ report }: { report: TenantSetupReport }) {
    return <section aria-labelledby="tenant-setup-results">
        <h3 id="tenant-setup-results">Administrator access verified</h3>
        <p>Authenticated Workfront customer access: <strong>Verified</strong></p>
        <p>Workfront system administrator: <strong>Verified</strong></p>
        <p>Workfront customer-to-organization binding: <strong>Verified</strong></p>
        <p>Checked instance: {report.data.workfrontHost}</p>
        <p>Organization: {report.data.organizationId}</p>
        <p>Workfront customer: {report.data.customerId}</p>
        <p className="hint">This is a read-only preflight, not an activated connection. Submissions remain disabled.
            No subscriptions were registered by this check; delivery remains unverified. Complete registration and
            subscription setup separately, then sign in above to open the submission panel.</p>
        <p className="hint">Setup request: {report.requestId}</p>
    </section>;
}

export function TenantRegistrationResults({ report }: { report: TenantConnectionReport }) {
    return <section aria-labelledby="tenant-registration-results">
        <h3 id="tenant-registration-results">Workfront connection registered</h3>
        <p>Organization: {report.data.imsOrgId}</p>
        <p>Registered instance: {report.data.workfrontHost}</p>
        <p className="hint">The customer binding is saved on the publisher backend. No administrator token is stored.
            Complete deletion subscription setup below, then sign in above to open the submission panel.</p>
        <p className="hint">Registration request: {report.requestId}</p>
    </section>;
}

export function TenantSubscriptionResults({ report }: { report: TenantSubscriptionReport }) {
    return <section aria-labelledby="tenant-subscription-results">
        <h3 id="tenant-subscription-results">Deletion subscriptions registered</h3>
        <p>Workfront confirmed both registrations for {report.data.workfrontHost} during this check.</p>
        <ul>{report.data.subscriptions.map(subscription => <li key={subscription.objCode}>
            {subscription.objCode} / DELETE: registered.
            {" "}{subscription.deliveryStatus === "observed" && subscription.firstObservedAt !== null
                ? `A real notification was received at ${new Date(subscription.firstObservedAt).toISOString()}.`
                : "Delivery unverified; no real notification has been received."}
        </li>)}</ul>
        <p className="hint">Registration is a point-in-time check, not an ongoing health guarantee.
            A notification for one subscription does not verify the other. Sign in above to open the submission panel.
            No test documents were created or deleted.</p>
        <p className="hint">Subscription request: {report.requestId}</p>
    </section>;
}

export function TenantTemplateResults({ templates, template, busy, onSelect }: {
    templates: TemplateSummary[];
    template?: ApprovalTemplate;
    busy: boolean;
    onSelect: (templateId: string) => void;
}) {
    return <section aria-labelledby="tenant-template-results">
        <h4 id="tenant-template-results">Registered-instance approval templates</h4>
        {templates.length === 0 ? <p role="status">No approval templates are available to this account.</p> : <>
            <label htmlFor="tenant-approval-template">Approval template</label>
            <select id="tenant-approval-template" disabled={busy}
                value={template?.templateId ?? ""} onChange={event => onSelect(event.target.value)}>
                <option value="">Select an approval template</option>
                {templates.map(item => <option key={item.templateId} value={item.templateId}>{item.name}</option>)}
            </select>
        </>}
        {template && <p role="status">Template details loaded: {template.name}. No approval was created.</p>}
    </section>;
}

export default function TenantSetup({ oauth, storage, busy, runLocked, onConnect, initialHost, signInRequired = false, onDisabled, newCustomer = false, onUnregistered }: {
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">;
    storage?: ClientStorage;
    busy: boolean;
    runLocked: <T>(work: () => Promise<T>) => Promise<T | undefined>;
    onConnect: (settings: ConnectionSettings) => void;
    initialHost?: string;
    signInRequired?: boolean;
    onDisabled?: (host: string) => void;
    newCustomer?: boolean;
    onUnregistered?: () => void;
}) {
    const [subdomain, setSubdomain] = useState(initialHost?.split(".")[0] ?? "");
    const [remember, setRemember] = useState(true);
    const [error, setError] = useState<unknown>();
    const [mode, setMode] = useState<"signIn" | "setup" | "adminRequired">("signIn");
    const failed = async (error: unknown) => {
        const adminRequired = error instanceof IntegrationError &&
            (error.code === "TENANT_SETUP_ADMIN_REQUIRED" || error.code === "WORKFRONT_ADMIN_REQUIRED");
        if (isTenantNotConfigured(error) || adminRequired) {
            try {
                if (storage) await forgetTenantBrowserReference(storage, workfrontHostFromSubdomain(subdomain));
                setError(undefined);
                setMode(adminRequired ? "adminRequired" : "setup");
                onUnregistered?.();
            } catch (resetError) { setError(resetError); }
        } else if (isOrganizationDisabled(error) && onDisabled) {
            onDisabled(workfrontHostFromSubdomain(subdomain));
        } else setError(error);
    };
    const connect = async () => {
        try {
            await runLocked(async () => {
                setError("");
                const host = workfrontHostFromSubdomain(subdomain);
                let connected: ConnectionSettings;
                if (remember) {
                    if (!storage) throw new Error("Express browser storage is unavailable. Uncheck Remember this registered-instance account to sign in for this panel only.");
                    connected = mode === "setup" ?
                        await startRememberedTenantSession(oauth, storage, host, { setupOrganization: true }) :
                        await startRememberedTenantSession(oauth, storage, host);
                } else {
                    if (storage) await disconnectRememberedTenantSession(storage, host);
                    connected = (await (mode === "setup" ? connectTenantOrganization(oauth, host) :
                        connectRegisteredTenant(oauth, host))).settings;
                }
                onConnect(connected);
            });
        } catch (error) {
            await failed(error);
        }
    };
    return <section className="form-section" aria-labelledby="tenant-connection-heading">
        <h2 id="tenant-connection-heading">{mode === "setup" ? "Connect your organization" :
            mode === "adminRequired" ? "Contact your administrator" : "Connect your Workfront instance"}</h2>
        {mode === "signIn" && <>
        <p>Sign in with the Adobe account you use for Workfront. Administrator rights are not required
            after your instance has been set up.</p>
        {newCustomer ? <p role="status">Start with new customer setup. Sign in to check your organization
            and administrator access.</p> : signInRequired &&
            <p role="status">It's time to sign in again. Sign in to renew your Workfront connection.</p>}
        <label htmlFor="tenant-workfront-host">Workfront customer subdomain</label>
        <p id="tenant-workfront-help" className="hint">Enter your customer subdomain for Workfront.</p>
        <p id="tenant-workfront-example" className="hint">Example: company.my.workfront.adobe.com.
            Enter only company.</p>
        <div className="tenant-workfront-address">
            <input id="tenant-workfront-host" value={subdomain} disabled={busy} placeholder="company"
                maxLength={63} autoCapitalize="none" autoComplete="off" spellCheck={false}
                aria-describedby="tenant-workfront-help tenant-workfront-example tenant-workfront-suffix"
                onChange={event => {
                    setSubdomain(event.target.value); setError("");
                }} />
            <span id="tenant-workfront-suffix">{WORKFRONT_PRODUCTION_SUFFIX}</span>
        </div>
        </>}
        {mode !== "signIn" && <>
            <p className="connection-instance">{workfrontHostFromSubdomain(subdomain)}</p>
            <p role="status">{mode === "setup" ?
                "Your organization is not connected. A Workfront system administrator can connect it for everyone in your organization." :
                "Your organization is not connected. Contact your Workfront system administrator to connect it, then sign in again."}</p>
            {mode === "setup" && <p>Connect organization registers the instance and configures its deletion
                subscriptions. No Express files or Workfront documents are changed. A fresh administrator
                sign-in is required.</p>}
        </>}
        {mode !== "adminRequired" && <>
        <label className="remember-connection">
            <input type="checkbox" checked={remember} disabled={busy} onChange={event => setRemember(event.target.checked)} />
            <span>Remember this registered-instance account for up to 30 days</span>
        </label>
        <p className="hint">Use a trusted browser. Refresh tokens stay encrypted on the publisher backend.
            This add-on reconnects automatically for up to 30 days using your saved Adobe account,
            which may differ from your current Express account.</p>
        </>}
        <div className="receipt-actions">
        {mode !== "adminRequired" && <Button type="button" variant="accent" disabled={busy || !subdomain.trim()} onClick={connect}>
            {mode === "setup" ? "Connect organization" :
                signInRequired && !newCustomer ? "Sign in again" : "Sign in to registered instance"}
        </Button>}
        {mode !== "signIn" && <Button type="button" variant="secondary" disabled={busy} onClick={() => {
            setMode("signIn"); setError("");
        }}>Change instance or account</Button>}
        </div>
        {busy && <LoadingIndicator label={mode === "setup" ? "Connecting your organization..." : "Connecting to Workfront..."} />}
        {error !== undefined && error !== "" && <TenantSetupFailure error={error} />}
    </section>;
}
