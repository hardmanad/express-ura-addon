import React, { useRef, useState } from "react";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { SERVICE_MODE, DEFAULT_WORKFRONT_HOST, type ConnectionSettings as Settings } from "../config";
import { connectFixedInstallation } from "../services/fixed-installation";
import { disconnectRememberedFixedSession, startRememberedFixedSession } from "../services/session";
import { runSignInDiagnostic, type SignInDiagnosticReport } from "../services/diagnostics";
import TenantSetup, { TenantSetupFailure } from "./TenantSetup";
import LoadingIndicator from "./LoadingIndicator";

export function SignInDiagnosticResults({ report }: { report: SignInDiagnosticReport }) {
    const statuses = { verified: "Verified", unverified: "Unverified", failed: "Failed", notChecked: "Not checked" };
    return <section aria-labelledby="diagnostic-heading">
        <h3 id="diagnostic-heading">Sign-in diagnostic</h3>
        <p>Panel-only Adobe OAuth and token exchange completed. This check did not connect the panel or save a session.</p>
        <dl>
            {([
                ["Adobe individual identity", report.data.adobeIdentity],
                [report.data.organizationScope === "configuredBackend" ?
                    "Configured backend authorization" : "Selected organization membership", report.data.organizationAccess],
                ["Workfront project access", report.data.workfrontAccess]
            ] as const).map(([label, check]) => <React.Fragment key={label}>
                <dt>{label}: <strong>{statuses[check.status]}</strong></dt>
                <dd role={check.status === "failed" ? "alert" : undefined}>
                    {check.message} <span className="hint">({check.code})</span>
                </dd>
            </React.Fragment>)}
        </dl>
        {report.data.workfrontHost && <p>Checked Workfront instance: {report.data.workfrontHost}</p>}
        <p className="hint">This uses the SPA credential, not remembered Web App sign-in. It does not certify
            external-organization discovery, administrator rights, URA access, or subscription readiness.</p>
        <p className="hint">Diagnostic request: {report.requestId}</p>
    </section>;
}

type ConnectionProps = {
    sdk: AddOnSDKAPI; onConnect: (settings: Settings) => void; developerMode?: boolean; disabled?: boolean;
    initialHost?: string; signInRequired?: boolean;
    onDisabled?: (host: string) => void;
    newCustomer?: boolean; onUnregistered?: () => void;
};

export default function ConnectionSettings(props: ConnectionProps) {
    return SERVICE_MODE === "multiTenant" ? <MultiTenantConnection {...props} /> : <FixedInstallation {...props} />;
}

export function MultiTenantConnection({ sdk, onConnect, initialHost, signInRequired, onDisabled, newCustomer, onUnregistered }: ConnectionProps) {
    const lock = useRef(false);
    const [busy, setBusy] = useState(false);
    async function runLocked<T>(work: () => Promise<T>): Promise<T | undefined> {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        try { return await work(); }
        finally { lock.current = false; setBusy(false); }
    }
    return <TenantSetup oauth={sdk.app.oauth} storage={sdk.instance?.clientStorage}
        busy={busy} runLocked={runLocked} onConnect={onConnect} initialHost={initialHost} signInRequired={signInRequired}
        onDisabled={onDisabled} newCustomer={newCustomer} onUnregistered={onUnregistered} />;
}

export function ConnectedWorkfront({ host, label, disabled, disconnecting, onDisconnect }: {
    host: string; label: string; disabled: boolean; disconnecting: boolean; onDisconnect: () => void;
}) {
    const [open, setOpen] = useState(false);
    return <footer className="connection-footer" aria-label="Workfront connection">
        <button type="button" className="connection-toggle" aria-expanded={open}
            aria-controls="workfront-connection-actions" onClick={() => setOpen(value => !value)}>
            <span className="connection-summary"><span className="eyebrow">{label}</span>
                <span className="connection-host" title={host}>{host}</span></span>
        </button>
        <div id="workfront-connection-actions" className="connection-actions" aria-hidden={!open}>
            <div className="connection-actions-inner">
                <div className="connection-disconnect">
                    <Button size="s" variant="secondary" disabled={!open || disabled || disconnecting} onClick={onDisconnect}>
                        {disconnecting && <ProgressCircle slot="icon" size="s" indeterminate label="Disconnecting" />}
                        {disconnecting ? "Disconnecting..." : "Disconnect"}
                    </Button>
                </div>
            </div>
        </div>
    </footer>;
}

function FixedInstallation({ sdk, onConnect, disabled = false }: ConnectionProps) {
    const [remember, setRemember] = useState(true);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>();
    const [diagnostic, setDiagnostic] = useState<SignInDiagnosticReport>();
    const lock = useRef(false);
    async function run(work: () => Promise<void>) {
        if (lock.current || disabled) return;
        lock.current = true;
        setBusy(true);
        setError(undefined);
        setDiagnostic(undefined);
        try { await work(); }
        catch (error) { setError(error); }
        finally { lock.current = false; setBusy(false); }
    }
    async function signIn(setup: boolean) {
        await run(async () => {
            if (remember) {
                onConnect(await startRememberedFixedSession(sdk.app.oauth, sdk.instance.clientStorage, {
                    setupInstallation: setup
                }));
            } else {
                await disconnectRememberedFixedSession(sdk.instance.clientStorage);
                onConnect(await connectFixedInstallation(sdk.app.oauth, setup));
            }
        });
    }
    return <section className="form-section" aria-labelledby="fixed-connection-heading">
        <h2 id="fixed-connection-heading">Sign in to Workfront</h2>
        <p>Use your own Adobe account for {DEFAULT_WORKFRONT_HOST}. Workfront actions run as you.</p>
        <label className="remember-connection">
            <input type="checkbox" checked={remember} disabled={busy || disabled} onChange={event => setRemember(event.target.checked)} />
            <span>Remember this browser for up to 30 days</span>
        </label>
        <p className="hint">Refresh tokens stay encrypted on your installation's backend. Use a trusted browser.
            Uncheck Remember to sign in for this panel only.</p>
        <div className="receipt-actions">
            <Button variant="accent" disabled={busy || disabled} onClick={() => signIn(false)}>Sign in to Workfront</Button>
            <Button variant="secondary" disabled={busy || disabled} onClick={() => run(async () => {
                setDiagnostic(await runSignInDiagnostic(sdk.app.oauth));
            })}>Check panel-only sign-in</Button>
        </div>
        <details>
            <summary>Workfront administrator setup</summary>
            <p>A Workfront system administrator must initialize this installation and automatically register both
                deletion subscriptions before anyone can use it. No hostname entry or publisher connection permission is needed.</p>
            <p>Setup verifies database tracking and the subscriptions. It does not create or delete Workfront documents.
                If setup was interrupted, sign in again to reconcile the same installation.</p>
            <Button variant="secondary" disabled={busy || disabled} onClick={() => signIn(true)}>Sign in and set up installation</Button>
        </details>
        <p className="hint">The read-only sign-in diagnostic does not connect, initialize or save a session.</p>
        {busy && <LoadingIndicator label="Verifying your Workfront installation..." />}
        {error !== undefined && <TenantSetupFailure error={error} />}
        {diagnostic && <SignInDiagnosticResults report={diagnostic} />}
    </section>;
}
