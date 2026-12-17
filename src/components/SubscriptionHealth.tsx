import React, { useEffect, useRef, useState } from "react";
import { Button } from "@swc-react/button";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import type { ConnectionSettings } from "../config";
import type { TenantSubscriptionStatus } from "../contracts/tenancy";
import { getSubscriptionStatus, recheckSubscriptionHealth, checkSubscriptionHealth } from "../services/subscription-health";
import { IntegrationError } from "../services/http";
import LoadingIndicator from "./LoadingIndicator";
import { TenantSetupFailure } from "./TenantSetup";

type ViewProps = React.PropsWithChildren<{
    status?: TenantSubscriptionStatus;
    error?: unknown;
    busy: boolean;
    disabled: boolean;
    repairOpen: boolean;
    repairUncertain: boolean;
    onCheck: () => Promise<void>;
    onRepair: () => Promise<void>;
    onConfirmRepair: (open: boolean) => void;
}>;

const diagnosticStages = {
    lookup: "Read the saved subscription",
    list: "Search the subscription list",
    verification: "Verify the subscription configuration",
    create: "Create a managed subscription",
    upgrade: "Upgrade a managed subscription"
};
const diagnosticReasons = {
    http_error: "Workfront rejected the request.",
    non_json: "Workfront did not return a readable JSON response.",
    invalid_json: "Workfront returned invalid JSON.",
    error_response: "Workfront returned an error inside its response.",
    unrecognized_list: "Workfront returned an unrecognized subscription-list format.",
    inconsistent_pagination: "Workfront's subscription-list pagination could not be verified.",
    transport: "The request failed or timed out before a response was received.",
    verification: "The managed subscription could not be confirmed.",
    scan_limit: "The subscription list exceeded the safe search limit."
};

export function SubscriptionHealthView({
    status, error, busy, disabled, repairOpen, repairUncertain, onCheck, onRepair, onConfirmRepair, children
}: ViewProps) {
    const administratorProblem = status?.isAdmin && (!status.submissionAllowed || Boolean(status.health) || error !== undefined);
    const repairUnknown = repairUncertain || status?.health?.subscriptions.some(item => item.repairStatus === "unknown");
    const locked = disabled || busy;
    const connectionFailure = error !== undefined && !administratorProblem ? <section className="result-card">
        <p role="alert" className="error">The Workfront connection status could not be checked. Try again or reconnect.</p>
        <div className="receipt-actions">
            <Button size="s" variant="secondary" disabled={locked} onClick={onCheck}>Try again</Button>
        </div>
    </section> : null;

    if (!status) return connectionFailure ?? <LoadingIndicator label="Connecting to Workfront..." />;
    if (administratorProblem) {
        const problems = status.health?.subscriptions.filter(item =>
            !["healthy", "stale"].includes(item.status) || item.repairStatus !== "idle") ?? [];
        return <section className="subscription-health" aria-labelledby="configuration-problem-heading">
            <h2 id="configuration-problem-heading">{status.submissionAllowed
                ? "Check Workfront administrator configuration" : "Fix Workfront administrator configuration"}</h2>
            {status.submissionAllowed ? <p role="alert">Workfront subscription verification could not be completed.
                Submission forms and saved data are hidden in this administrator panel until verification succeeds.
                Ordinary users can still submit using the last confirmed configuration.</p> :
                <p role="alert">This connection needs attention before new files or versions can be uploaded.
                    Submission forms and saved submission data are hidden until the configuration is fixed.</p>}
            <p className="hint">Workfront instance: {status.workfrontHost}</p>
            <ul className="subscription-health-list">{problems.map(item => <li key={item.objCode}>
                <strong>{item.objCode} / DELETE</strong>
                <p>{item.message}</p>
                {item.diagnostic && <div className="hint">
                    <p>Failed check: {diagnosticStages[item.diagnostic.stage]}.</p>
                    <p>{diagnosticReasons[item.diagnostic.reason]} {item.diagnostic.httpStatus !== null
                        ? `HTTP ${item.diagnostic.httpStatus}.` : "No HTTP response status was recorded."}</p>
                    <p>Error code: {item.diagnostic.code}</p>
                </div>}
                {item.checkedAt !== null && <p className="hint">Checked: {new Date(item.checkedAt).toISOString()}</p>}
            </li>)}</ul>
            {problems.length === 0 && !status.submissionAllowed && <p className="error">The publisher configuration does not permit uploads.
                Contact the add-on publisher to restore this connection.</p>}
            {error !== undefined && <TenantSetupFailure error={error} />}
            {busy && <LoadingIndicator label="Checking Workfront configuration..." />}
            <div className="receipt-actions">
                <Button size="s" variant="secondary" disabled={locked} onClick={onCheck}>Check again</Button>
                <Button size="s" variant="secondary" disabled={locked || repairUnknown} onClick={() => onConfirmRepair(true)}>
                    Repair subscriptions
                </Button>
            </div>
            {repairUnknown && <p className="hint error">A previous repair could not be confirmed. Use Check again
                to reconcile its status before attempting another repair.</p>}
            {repairOpen && <div className="result-card">
                <p>Repair this connection's managed deletion subscriptions? Confirm with a fresh Workfront administrator
                    sign-in. Customer documents and saved links will not be changed.</p>
                <div className="receipt-actions">
                    <Button size="s" variant="secondary" disabled={locked || repairUnknown} onClick={onRepair}>Sign in and repair</Button>
                    <Button size="s" variant="secondary" disabled={busy} onClick={() => onConfirmRepair(false)}>Cancel repair</Button>
                </div>
            </div>}
            <p className="hint">If Workfront reports a disabled or frozen subscription, or conflicting configuration,
                follow the problem details above and contact the add-on publisher if manual recovery is needed.
                Do not create duplicate subscriptions. Fixing configuration does not establish recovery of missed deletions.</p>
        </section>;
    }
    return <>
        {connectionFailure}
        {!status.submissionAllowed && <section className="result-card">
            <p role="alert">There is a problem with this add-on's administrator configuration. New file and version uploads
                are unavailable. Ask your Workfront system administrator to sign in to this add-on to fix it.</p>
            <div className="receipt-actions">
                <Button size="s" variant="secondary" disabled={locked} onClick={onCheck}>Try again</Button>
            </div>
        </section>}
        {children}
    </>;
}

export default function SubscriptionHealth({ settings, oauth, disabled, onBusyChange, onStatusChange, onChecked, children }: React.PropsWithChildren<{
    settings: ConnectionSettings;
    oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">;
    disabled: boolean;
    onBusyChange: (busy: boolean) => void;
    onStatusChange: (status: TenantSubscriptionStatus) => void;
    onChecked: () => void;
}>) {
    const [status, setStatus] = useState<TenantSubscriptionStatus>();
    const [error, setError] = useState<unknown>();
    const [busy, setBusy] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const [repairOpen, setRepairOpen] = useState(false);
    const [repairUncertain, setRepairUncertain] = useState(false);
    const lock = useRef(false);
    const generation = useRef(0);

    useEffect(() => {
        if (disabled || lock.current) return;
        const controller = new AbortController();
        const active = ++generation.current;
        getSubscriptionStatus(settings, controller.signal).then(report => {
            if (active !== generation.current) return;
            setStatus(report.data);
            onStatusChange(report.data);
            setError(undefined);
            setRepairUncertain(false);
        }).catch(error => {
            if (!controller.signal.aborted && active === generation.current) setError(error);
        });
        return () => { controller.abort(); generation.current++; };
    }, [settings, refresh, disabled, onStatusChange]);

    useEffect(() => {
        if (disabled) return;
        const timer = setInterval(() => {
            if (!lock.current && document.visibilityState === "visible") setRefresh(value => value + 1);
        }, 60_000);
        return () => clearInterval(timer);
    }, [disabled]);
    useEffect(() => () => { onBusyChange(false); }, [onBusyChange]);

    async function run(repair: boolean) {
        if (disabled || lock.current || (repair && (!status?.isAdmin || repairUncertain))) return;
        lock.current = true;
        setBusy(true);
        onBusyChange(true);
        setError(undefined);
        setRepairOpen(false);
        const active = ++generation.current;
        try {
            if (repair) await checkSubscriptionHealth(oauth, settings, true);
            else if (status?.isAdmin) await recheckSubscriptionHealth(settings);
            const report = await getSubscriptionStatus(settings);
            if (active !== generation.current) return;
            setStatus(report.data);
            onStatusChange(report.data);
            setRepairUncertain(false);
        } catch (error) {
            if (active !== generation.current) return;
            if (repair && (!(error instanceof IntegrationError) || error.reconciliationRequired)) setRepairUncertain(true);
            setError(error);
        } finally {
            lock.current = false;
            if (active === generation.current) {
                setBusy(false);
                onBusyChange(false);
                onChecked();
            }
        }
    }

    return <SubscriptionHealthView status={status} error={error} busy={busy} disabled={disabled}
        repairOpen={repairOpen} repairUncertain={repairUncertain} onCheck={() => run(false)} onRepair={() => run(true)}
        onConfirmRepair={setRepairOpen}>{children}</SubscriptionHealthView>;
}
