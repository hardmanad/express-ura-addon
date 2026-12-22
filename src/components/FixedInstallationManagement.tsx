import React, { useRef, useState } from "react";
import { Button } from "@swc-react/button";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { DEFAULT_WORKFRONT_HOST } from "../config";
import { manageFixedCleanup, type FixedCleanup } from "../services/fixed-installation";
import { IntegrationError } from "../services/http";
import { TenantSetupFailure } from "./TenantSetup";
import LoadingIndicator from "./LoadingIndicator";

export default function FixedInstallationManagement({ sdk, disabled, onBusyChange, onActivityBlocked }: {
    sdk: AddOnSDKAPI; disabled: boolean; onBusyChange: (busy: boolean) => void; onActivityBlocked: () => void;
}) {
    const [status, setStatus] = useState<FixedCleanup>();
    const [confirm, setConfirm] = useState(false);
    const [busy, setBusy] = useState(false);
    const [uncertain, setUncertain] = useState(false);
    const [error, setError] = useState<unknown>();
    const lock = useRef(false);
    const idempotencyKey = useRef<string>();
    async function run(operation: "getFixedCleanup" | "startFixedCleanup" | "continueFixedCleanup") {
        if (lock.current || disabled || (operation !== "getFixedCleanup" && uncertain)) return;
        lock.current = true;
        setBusy(true);
        onBusyChange(true);
        setError(undefined);
        try {
            if (operation === "startFixedCleanup") idempotencyKey.current ??= crypto.randomUUID();
            if (operation === "continueFixedCleanup" && !status?.jobId) throw new Error("Check cleanup status before continuing.");
            const data = await manageFixedCleanup(sdk.app.oauth, operation === "startFixedCleanup"
                ? { operation, idempotencyKey: idempotencyKey.current! }
                : operation === "continueFixedCleanup" ? { operation, jobId: status!.jobId! } : { operation });
            if (status?.jobId && data.jobId !== status.jobId) {
                throw new IntegrationError("The cleanup job changed. Existing tracking was kept.", "INVALID_RESPONSE", true);
            }
            setStatus(data);
            setConfirm(false);
            setUncertain(false);
            if (data.phase !== "idle") onActivityBlocked();
        } catch (error) {
            if (operation !== "getFixedCleanup" && (!(error instanceof IntegrationError) ||
                error.reconciliationRequired || ["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code) || /^HTTP_5/.test(error.code))) {
                setUncertain(true);
                onActivityBlocked();
            }
            setError(error);
        } finally {
            lock.current = false;
            setBusy(false);
            onBusyChange(false);
        }
    }
    const locked = disabled || busy;
    return <details className="form-section">
        <summary>Prepare self-hosted uninstall (administrator)</summary>
        <p>Remove this installation's managed Workfront deletion subscriptions before deleting its App Builder project.
            This action does not delete Workfront documents, approvals, Database records or Files.</p>
        <p className="hint">Fixed instance: {DEFAULT_WORKFRONT_HOST}. Every action requires a fresh Workfront
            system administrator sign-in.</p>
        <Button variant="secondary" disabled={locked} onClick={() => run("getFixedCleanup")}>Sign in and check cleanup</Button>
        {status?.phase === "idle" && !confirm && <Button variant="secondary" disabled={locked || uncertain}
            onClick={() => setConfirm(true)}>Prepare uninstall</Button>}
        {confirm && <section className="result-card">
            <p role="alert">Stop this installation and remove only its managed subscriptions? New application access
                will be blocked. Keep the App Builder project until subscription removal is confirmed.
                Reinstallation requires a fresh workspace.</p>
            <Button variant="secondary" disabled={locked || uncertain}
                onClick={() => run("startFixedCleanup")}>Sign in and remove managed subscriptions</Button>
            <Button variant="secondary" disabled={locked} onClick={() => setConfirm(false)}>Cancel</Button>
        </section>}
        {status && status.phase !== "idle" && <section className="result-card">
            <p role="status">{status.subscriptionsRemoved
                ? "Managed subscription removal is confirmed. The operator can now remove the intended App Builder project/resources."
                : "Cleanup is in progress. Application access is blocked; local tracking and uncertain outcomes are retained."}</p>
            {status.blockers.length > 0 && <ul>{status.blockers.map(code => <li key={code}>{code}</li>)}</ul>}
            {!status.subscriptionsRemoved && <Button variant="secondary" disabled={locked || uncertain}
                onClick={() => run("continueFixedCleanup")}>Sign in and continue cleanup</Button>}
            <p className="hint">Cleanup job: {status.jobId}</p>
        </section>}
        {uncertain && <p role="alert">Removal could not be confirmed. Check cleanup to reconcile the original job
            before another action. Do not delete the App Builder project yet.</p>}
        <p className="hint">Project deletion and platform retention are separate operator responsibilities.
            Subscription cleanup does not certify immediate erasure of stored data.</p>
        {busy && <LoadingIndicator label="Checking managed subscription cleanup..." />}
        {error !== undefined && <TenantSetupFailure error={error} />}
    </details>;
}
