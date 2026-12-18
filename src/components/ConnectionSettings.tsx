import React, { useRef, useState } from "react";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import { DEVELOPER_TOOLS_ENABLED, SERVICE_MODE, DEFAULT_APPROVAL_PROXY_URL, DEFAULT_WORKFRONT_HOST, DEFAULT_WORKFRONT_PROXY_URL, validateConnection, type ConnectionSettings as Settings } from "../config";
import { errorMessage } from "../services/http";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { connectToWorkfront } from "../services/auth";
import { disconnectRememberedSession, startRememberedSession } from "../services/session";
import { runSignInDiagnostic, type SignInDiagnosticReport } from "../services/diagnostics";
import TenantSetup from "./TenantSetup";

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
    sdk: AddOnSDKAPI; onConnect: (settings: Settings) => void; developerMode?: boolean;
    initialHost?: string; signInRequired?: boolean;
    onDisabled?: (host: string) => void;
    newCustomer?: boolean; onUnregistered?: () => void;
};

export default function ConnectionSettings(props: ConnectionProps) {
    return SERVICE_MODE === "multiTenant" ? <MultiTenantConnection {...props} /> : <SingleTenantConnection {...props} />;
}

export function MultiTenantConnection({ sdk, onConnect, initialHost, signInRequired, onDisabled, newCustomer, onUnregistered }: ConnectionProps) {
    const lock = useRef(false);
    const [busy, setBusy] = useState(false);
    async function runLocked<T,>(work: () => Promise<T>): Promise<T | undefined> {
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

function SingleTenantConnection({ sdk, onConnect, developerMode = false }: ConnectionProps) {
    const formRef = useRef<HTMLFormElement>(null);
    const connectingRef = useRef(false);
    const [connecting, setConnecting] = useState(false);
    const [remember, setRemember] = useState(true);
    const [diagnosing, setDiagnosing] = useState(false);
    const [diagnostic, setDiagnostic] = useState<SignInDiagnosticReport>();
    const [settings, setSettings] = useState<Settings>({
        workfrontHost: DEFAULT_WORKFRONT_HOST,
        workfrontToken: "",
        workfrontTokenType: "Bearer",
        workfrontProxyUrl: DEFAULT_WORKFRONT_PROXY_URL,
        proxyUrl: DEFAULT_APPROVAL_PROXY_URL,
        invocationToken: "",
        imsOrgId: ""
    });
    const [error, setError] = useState("");
    const update = (key: keyof Settings, value: string) => setSettings(previous => ({ ...previous, [key]: value }));
    const connect = async () => {
        if (connectingRef.current) return;
        setError("");
        setDiagnostic(undefined);
        if (!formRef.current?.reportValidity()) return;
        connectingRef.current = true;
        setConnecting(true);
        try {
            const validated = validateConnection(settings);
            await disconnectRememberedSession(sdk.instance.clientStorage);
            onConnect(validated);
        } catch (error) {
            setError(errorMessage(error));
        } finally {
            connectingRef.current = false;
            setConnecting(false);
        }
    };
    const signIn = async () => {
        if (connectingRef.current) return;
        connectingRef.current = true;
        setConnecting(true);
        setError("");
        setDiagnostic(undefined);
        try {
            if (remember) {
                onConnect(await startRememberedSession(sdk.app.oauth, sdk.instance.clientStorage));
            } else {
                await disconnectRememberedSession(sdk.instance.clientStorage);
                onConnect(await connectToWorkfront(sdk.app.oauth));
            }
        } catch (error) {
            setError(errorMessage(error));
        } finally {
            connectingRef.current = false;
            setConnecting(false);
        }
    };
    const diagnose = async () => {
        if (connectingRef.current) return;
        connectingRef.current = true;
        setConnecting(true);
        setDiagnosing(true);
        setError("");
        setDiagnostic(undefined);
        try {
            setDiagnostic(await runSignInDiagnostic(sdk.app.oauth));
        } catch (error) {
            setError(errorMessage(error));
        } finally {
            connectingRef.current = false;
            setConnecting(false);
            setDiagnosing(false);
        }
    };
    return <section aria-labelledby="connection-heading">
        <div className="connection-intro">
            <h2 id="connection-heading">Your review workflow, connected</h2>
            <p>Sign in with the Adobe account you use for Workfront. We'll verify your access before connecting.</p>
            <label className="remember-connection">
                <input type="checkbox" checked={remember} disabled={connecting} onChange={event => setRemember(event.target.checked)} />
                <span>Remember this browser for up to 30 days</span>
            </label>
            <div className="submit-area">
                <Button type="button" variant="accent" disabled={connecting} onClick={signIn}>
                    {connecting && !diagnosing && <ProgressCircle slot="icon" size="s" indeterminate label="Connecting to Workfront" />}
                    {connecting && !diagnosing ? "Connecting..." : "Connect to Workfront"}
                </Button>
            </div>
            <Button type="button" variant="secondary" disabled={connecting} onClick={diagnose}>
                {diagnosing && <ProgressCircle slot="icon" size="s" indeterminate label="Checking panel-only sign-in" />}
                {diagnosing ? "Checking sign-in..." : "Check panel-only sign-in"}
            </Button>
            <p className="hint">Separate read-only diagnostic. It does not connect, remember this browser,
                or modify Workfront documents.</p>
            <p className="hint" role="status">{diagnosing ?
                "Complete panel-only sign-in in the popup. Identity and authorization checks will appear below." : connecting ?
                "Complete sign-in in the popup. Your Workfront and approval access will then be checked." :
                remember ? "Refresh tokens stay encrypted on the server. This browser stores a sensitive session credential; use a trusted browser." :
                    "Panel-only sign-in uses the existing SPA credential. Tokens are cleared when this panel closes."}</p>
        </div>
        {error && <p role="alert" className="error">{error}</p>}
        {diagnostic && <SignInDiagnosticResults report={diagnostic} />}
        {DEVELOPER_TOOLS_ENABLED && developerMode && <details className="developer-settings">
        <summary>Developer connection</summary>
        <p className="hint">Tokens stay in this panel's memory and are cleared when it closes or you disconnect.</p>
        <form ref={formRef} onSubmit={event => { event.preventDefault(); connect(); }}
            onKeyDown={event => {
                if (event.key === "Enter" && !event.nativeEvent.isComposing && event.target instanceof HTMLInputElement) {
                    event.preventDefault();
                    connect();
                }
            }
        }>
            <label htmlFor="workfront-host">Workfront hostname</label>
            <input id="workfront-host" required value={settings.workfrontHost}
                onChange={event => update("workfrontHost", event.target.value)} />
            <label htmlFor="workfront-token">Workfront access token</label>
            <input id="workfront-token" type="password" autoComplete="off" required
                value={settings.workfrontToken} onChange={event => update("workfrontToken", event.target.value)} />
            <label htmlFor="workfront-token-type">Workfront token type</label>
            <select id="workfront-token-type" value={settings.workfrontTokenType} onChange={event => {
                const value = event.target.value;
                if (value === "Bearer" || value === "sessionID") {
                    setSettings(previous => ({ ...previous, workfrontTokenType: value }));
                }
            }}>
                <option value="Bearer">Bearer (OAuth / IMS access token)</option>
                <option value="sessionID">SessionID (Workfront session token)</option>
            </select>
            <p className="hint">Select the token's actual authentication type. This controls the Workfront REST proxy;
                the approval proxy continues to forward this token as Bearer.</p>
            <label htmlFor="workfront-proxy-url">Workfront proxy action URL</label>
            <input id="workfront-proxy-url" type="url" required value={settings.workfrontProxyUrl}
                onChange={event => update("workfrontProxyUrl", event.target.value)} />
            <label htmlFor="proxy-url">Approval proxy action URL</label>
            <input id="proxy-url" type="url" required placeholder="https://.../approval-proxy"
                value={settings.proxyUrl} onChange={event => update("proxyUrl", event.target.value)} />
            <label htmlFor="invocation-token">Action-invocation IMS token</label>
            <input id="invocation-token" type="password" autoComplete="off" required
                value={settings.invocationToken} onChange={event => update("invocationToken", event.target.value)} />
            <label htmlFor="ims-org">IMS organization ID</label>
            <input id="ims-org" required placeholder="...@AdobeOrg" value={settings.imsOrgId}
                onChange={event => update("imsOrgId", event.target.value)} />
            <div className="submit-area">
                <Button type="button" variant="accent" disabled={connecting} onClick={connect}>
                    {connecting && !diagnosing && <ProgressCircle slot="icon" size="s" indeterminate label="Connecting to Workfront" />}
                    Use developer connection
                </Button>
            </div>
        </form>
        <p className="hint">Use only a proxy you trust: it receives your Workfront token. Its configured tenant must match this hostname.</p>
        <p className="hint">Uploads require an individual IMS token with openid and read_organizations access.
            Private Runtime worker inputs contain your Workfront token and may be retained by Adobe Runtime;
            use only a namespace whose administrators you trust.</p>
        </details>}
    </section>;
}
