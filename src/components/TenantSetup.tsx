import React, { useState } from "react";
import { Button } from "@swc-react/button";
import type { AddOnSDKAPI, ClientStorage } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import type { ConnectionSettings } from "../config";
import {
    beginTenantSetup, registerTenantConnection, connectRegisteredTenant, workfrontHostFromSubdomain, WORKFRONT_PRODUCTION_SUFFIX,
    provisionTenantSubscriptions,
    type TenantSetupReport, type TenantConnectionReport, type TenantSubscriptionReport
} from "../services/tenant-setup";
import { startRememberedTenantSession, disconnectRememberedTenantSession } from "../services/session";
import { errorMessage, IntegrationError } from "../services/http";
import type { ApprovalTemplate, TemplateSummary } from "../contracts/approvals";
import LoadingIndicator from "./LoadingIndicator";
import { isOrganizationDisabled } from "../services/tenant-access";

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

export default function TenantSetup({ oauth, storage, busy, runLocked, onConnect, initialHost, signInRequired = false, onDisabled }: {
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">;
    storage?: ClientStorage;
    busy: boolean;
    runLocked: <T>(work: () => Promise<T>) => Promise<T | undefined>;
    onConnect: (settings: ConnectionSettings) => void;
    initialHost?: string;
    signInRequired?: boolean;
    onDisabled?: (host: string) => void;
}) {
    const [subdomain, setSubdomain] = useState(initialHost?.split(".")[0] ?? "");
    const [report, setReport] = useState<TenantSetupReport>();
    const [registration, setRegistration] = useState<TenantConnectionReport>();
    const [remember, setRemember] = useState(true);
    const [subscriptions, setSubscriptions] = useState<TenantSubscriptionReport>();
    const [error, setError] = useState<unknown>();
    const failed = (error: unknown) => {
        if (isOrganizationDisabled(error) && onDisabled) {
            onDisabled(workfrontHostFromSubdomain(subdomain));
        } else setError(error);
    };
    const check = async () => {
        try {
            await runLocked(async () => {
                setReport(undefined);
                setRegistration(undefined);
                setSubscriptions(undefined);
                setError("");
                setReport(await beginTenantSetup(oauth, workfrontHostFromSubdomain(subdomain)));
            });
        } catch (error) {
            failed(error);
        }
    };
    const register = async () => {
        try {
            await runLocked(async () => {
                setError("");
                setRegistration(undefined);
                setSubscriptions(undefined);
                setRegistration(await registerTenantConnection(oauth, workfrontHostFromSubdomain(subdomain)));
            });
        } catch (error) {
            failed(error);
        }
    };
    const provision = async () => {
        try {
            await runLocked(async () => {
                setError("");
                setSubscriptions(undefined);
                setSubscriptions(await provisionTenantSubscriptions(oauth, workfrontHostFromSubdomain(subdomain)));
            });
        } catch (error) {
            failed(error);
        }
    };
    const connect = async () => {
        try {
            await runLocked(async () => {
                setError("");
                const host = workfrontHostFromSubdomain(subdomain);
                let connected: ConnectionSettings;
                if (remember) {
                    if (!storage) throw new Error("Express browser storage is unavailable. Uncheck Remember this registered-instance account to sign in for this panel only.");
                    connected = await startRememberedTenantSession(oauth, storage, host);
                } else {
                    if (storage) await disconnectRememberedTenantSession(storage, host);
                    connected = (await connectRegisteredTenant(oauth, host)).settings;
                }
                onConnect(connected);
            });
        } catch (error) {
            failed(error);
        }
    };
    return <section className="form-section" aria-labelledby="tenant-connection-heading">
        <h2 id="tenant-connection-heading">Connect your Workfront instance</h2>
        <p>Sign in with the Adobe account you use for Workfront. Administrator rights are not required
            after your instance has been set up.</p>
        {signInRequired && <p role="status">It's time to sign in again. Sign in to renew your Workfront connection.</p>}
        <label htmlFor="tenant-workfront-host">Workfront customer subdomain</label>
        <p id="tenant-workfront-help" className="hint">Enter your customer subdomain for Workfront.</p>
        <p id="tenant-workfront-example" className="hint">Example: company.my.workfront.adobe.com.
            Enter only company.</p>
        <div className="tenant-workfront-address">
            <input id="tenant-workfront-host" value={subdomain} disabled={busy} placeholder="company"
                maxLength={63} autoCapitalize="none" autoComplete="off" spellCheck={false}
                aria-describedby="tenant-workfront-help tenant-workfront-example tenant-workfront-suffix"
                onChange={event => {
                    setSubdomain(event.target.value); setReport(undefined); setRegistration(undefined);
                    setSubscriptions(undefined);
                    setError("");
                }} />
            <span id="tenant-workfront-suffix">{WORKFRONT_PRODUCTION_SUFFIX}</span>
        </div>
        <label className="remember-connection">
            <input type="checkbox" checked={remember} disabled={busy} onChange={event => setRemember(event.target.checked)} />
            <span>Remember this registered-instance account for up to 30 days</span>
        </label>
        <p className="hint">Use a trusted browser. Refresh tokens stay encrypted on the publisher backend.
            This add-on reconnects automatically for up to 30 days using your saved Adobe account,
            which may differ from your current Express account.</p>
        <Button type="button" variant="accent" disabled={busy || !subdomain.trim()} onClick={connect}>
            {signInRequired ? "Sign in again" : "Sign in to registered instance"}
        </Button>
        {busy && <LoadingIndicator label="Connecting to Workfront..." />}
        {error !== undefined && error !== "" && <TenantSetupFailure error={error} />}
        <details className="technical-details">
        <summary>Set up a new Workfront instance (administrator only)</summary>
        <p>A Workfront System Administrator must register the instance and configure its deletion subscriptions
            before users can submit. Setup does not create, upload or delete documents.</p>
        <Button type="button" variant="secondary" disabled={busy || !subdomain.trim()} onClick={check}>
            Sign in and check administrator setup
        </Button>
        {report && !registration && <>
            <p>Register this instance for your organization. Registration is shared.
                A fresh administrator sign-in is required.</p>
            <Button type="button" variant="secondary" disabled={busy} onClick={register}>
                Register this Workfront connection
            </Button>
        </>}
        {report && !registration && <TenantSetupResults report={report} />}
        {registration && <TenantRegistrationResults report={registration} />}
        <h3>Deletion subscription setup</h3>
        <p>After registration, authorize Document and Document Version deletion subscriptions.
            This changes subscription configuration, not documents. A fresh administrator sign-in is required;
            no administrator token is saved.</p>
        <Button type="button" variant="secondary" disabled={busy || !subdomain.trim()} onClick={provision}>
            Sign in and set up deletion subscriptions
        </Button>
        {subscriptions && <TenantSubscriptionResults report={subscriptions} />}
        </details>
    </section>;
}
