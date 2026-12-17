import React, { useEffect, useRef, useState } from "react";
import { Button } from "@swc-react/button";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import LoadingIndicator from "./LoadingIndicator";
import { TenantSetupFailure } from "./TenantSetup";
import type { AdministratorDeletionContext, OrganizationCleanupJob, OrganizationDeletionContext } from "../contracts/organization-deletion";
export type { OrganizationCleanupJob } from "../contracts/organization-deletion";
import { getOrganizationDeletionContext, startOrganizationDeletion,
    continueOrganizationDeletion } from "../services/organization-deletion";
import { IntegrationError } from "../services/http";

export function OrganizationDeletionConsent({ host, organizationId, busy, onDelete }: {
    host: string; organizationId: string; busy: boolean;
    onDelete: () => void;
}) {
    const [confirmation, setConfirmation] = useState("");
    const [consent, setConsent] = useState(false);
    return <form className="organization-delete-confirmation" onSubmit={event => {
        event.preventDefault();
        if (!busy && consent && confirmation === host) onDelete();
    }}>
        <h3>Delete this organization's add-on data?</h3>
        <p>This cannot be undone. It removes the add-on connection and its stored data for
            <strong> all users in your organization</strong>, including saved sign-ins, submission tracking,
            approval/version tracking and deletion notifications. The add-on's managed Workfront event
            subscriptions will also be removed.</p>
        <p><strong>No Express files, Workfront documents, document versions, approvals or Frame.io assets
            will be deleted or changed.</strong> Files already transferred between the products stay as they are.
            Add-on references already saved inside Express documents are not edited.</p>
        <p>Organization: <strong>{organizationId}</strong><br />Workfront: <strong>{host}</strong></p>
        <p className="hint">A minimal, token-free completion receipt is retained for 30 days so removal
            can be confirmed after a lost response. Backup expiration follows the service's retention
            policy; immediate backup erasure is not promised.</p>
        <label htmlFor="organization-delete-host">Type the full Workfront hostname to confirm</label>
        <input id="organization-delete-host" value={confirmation} disabled={busy}
            autoCapitalize="none" autoComplete="off" spellCheck={false}
            onChange={event => setConfirmation(event.target.value)} />
        <label className="remember-connection">
            <input type="checkbox" checked={consent} disabled={busy}
                onChange={event => setConsent(event.target.checked)} />
            <span>I authorize permanent removal of this organization's add-on data for all users,
                including pending tracking/events and the minimal receipt retention described above.</span>
        </label>
        <Button type="submit" variant="negative" disabled={busy || !consent || confirmation !== host}>
            Delete organization and add-on data
        </Button>
    </form>;
}

export function OrganizationDisabledView({ host, systemAdmin, job, busy, error, supported = false,
    consentRequired = !job, organizationId, onVerify, onDelete, onContinue, onRefresh, onLeave }: {
    host: string; systemAdmin?: boolean; organizationId?: string;
    job?: OrganizationCleanupJob | null; busy: boolean; supported?: boolean; error?: unknown; consentRequired?: boolean;
    onVerify: () => void; onDelete: () => void; onContinue: () => void; onRefresh: () => void;
    onLeave: () => void;
}) {
    const heading = useRef<HTMLHeadingElement>(null);
    useEffect(() => { heading.current?.focus(); }, [host, job?.status === "complete"]);
    return <section className="organization-disabled" aria-labelledby="organization-disabled-heading">
        <h2 id="organization-disabled-heading" tabIndex={-1} ref={heading}>
            {job?.status === "complete" ? "Organization removed from this add-on" : "Your organization has been disabled"}
        </h2>
        <p className="connection-instance">{host}</p>
        {job?.status === "complete" ? <>
            <p role="status">Removal is complete. The organization's add-on connection and live integration
                data have been removed for all users.</p>
            <p>Your Express files, Workfront documents, versions, approvals and Frame.io assets are unchanged.
                Files already transferred between the products remain in place.</p>
            <p className="hint">The minimal completion receipt expires after 30 days. Previously saved references
                in Express documents were not edited. Backup expiration follows the service retention policy.</p>
            <Button type="button" variant="secondary" disabled={busy} onClick={onLeave}>Return to sign in</Button>
        </> : <>
            <p>Normal add-on actions are blocked for everyone in your organization.</p>
            {systemAdmin === false ? <p>Contact your Workfront system administrator with questions.
                You can no longer use this add-on while your organization is disabled.</p> :
                systemAdmin === true ? <>
                    <p>You are a verified Workfront system administrator.</p>
                    {job && !consentRequired ? <p>A removal request has already been accepted for this organization.
                        Leaving this screen does not cancel it or restore removed data. Review its progress and
                        continue the same request when allowed.</p> : supported && consentRequired ?
                        <p>You can leave the organization disabled and keep its add-on data, or permanently remove
                            the organization's add-on data for all users. Neither option re-enables normal access.</p> :
                        <p>Verify the latest removal status before taking another action.</p>}
                    {consentRequired && supported && organizationId &&
                        (!job || job.retryAllowed) && <OrganizationDeletionConsent key={`${organizationId}/${host}`}
                        host={host} organizationId={organizationId} busy={busy} onDelete={onDelete} />}
                    {!supported && <p role="status">Deletion is not currently available from this screen.
                        Normal access stays blocked. Refresh to verify the current state; an earlier removal
                        request may already be in progress.</p>}
                    {job && <section aria-labelledby="organization-cleanup-progress" aria-live="polite">
                        <h3 id="organization-cleanup-progress">Organization removal progress</h3>
                        <p>{job.message}</p>
                        <p className="hint">Stage: {job.phase.replace(/_/g, " ")}. Reference: {job.jobId}</p>
                        {job.blockers.length > 0 && <>
                            <h4>Waiting for safe cleanup</h4>
                            <ul>{job.blockers.map(blocker => <li key={blocker}>{blocker.replace(/_/g, " ").toLowerCase()}</li>)}</ul>
                        </>}
                        <p>Removal has not completed. Closing the add-on does not undo a committed deletion
                            request. Sign in as a system administrator again to discover and continue the same request.</p>
                        {supported && !consentRequired && job.retryAllowed &&
                            <Button type="button" variant="secondary" disabled={busy} onClick={onContinue}>
                            Sign in and continue removal
                        </Button>}
                        {!job.retryAllowed && <p role="status">Continuation is not currently allowed.
                            Refresh status before retrying.</p>}
                    </section>}
                    <Button type="button" variant="secondary" disabled={busy} onClick={onRefresh}>Refresh removal status</Button>
                </> : <>
                    <p>Contact your Workfront system administrator with questions. Administrator authority has
                        not been verified for this sign-in.</p>
                    <p>If you are a Workfront system administrator, sign in to review the option to remove
                        your organization's add-on data. This does not restore normal access.</p>
                    <Button type="button" variant="accent" disabled={busy} onClick={onVerify}>
                        Sign in to verify administrator access
                    </Button>
                </>}
            <Button type="button" variant="secondary" disabled={busy} onClick={onLeave}>
                {job ? "Leave removal for now" : "Leave organization disabled"}
            </Button>
        </>}
        {busy && <LoadingIndicator label="Verifying organization removal..." />}
        {error !== undefined && error !== "" && <TenantSetupFailure error={error} />}
    </section>;
}

export default function OrganizationDisabled({ host, oauth, onLeave }: {
    host: string; oauth: Pick<AddOnSDKAPI["app"]["oauth"], "authorize">; onLeave: () => Promise<void>;
}) {
    const [context, setContext] = useState<OrganizationDeletionContext>();
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState<unknown>();
    const [needsRefresh, setNeedsRefresh] = useState(false);
    const lock = useRef(false);
    const request = useRef<AbortController>();
    const startAttempt = useRef<{ idempotencyKey: string; revision: string }>();
    const selection = useRef<Pick<AdministratorDeletionContext, "imsOrgId" | "tenantId" | "connectionId">>();
    useEffect(() => () => { request.current?.abort(); }, []);
    const verified = context?.disabled && context.systemAdmin ? context : undefined;
    const administrator = verified && "tenantId" in verified ? verified : undefined;
    async function run(work: (signal: AbortSignal) => Promise<OrganizationDeletionContext>, destructive = false) {
        if (lock.current) return;
        lock.current = true;
        const controller = new AbortController();
        request.current = controller;
        setBusy(true);
        setError(undefined);
        try {
            const result = await work(controller.signal);
            if (controller.signal.aborted) return;
            if (result.disabled && result.systemAdmin) {
                const binding = selection.current;
                const changed = binding && (binding.imsOrgId !== result.imsOrgId ||
                    ("tenantId" in result && (binding.tenantId !== result.tenantId || binding.connectionId !== result.connectionId)));
                const changedJob = verified?.deletion.job && verified.deletion.job.jobId !== result.deletion.job?.jobId;
                if (changed || changedJob) {
                    throw new IntegrationError("The organization connection changed. Return to sign in before reviewing another removal.",
                        "DELETION_SELECTION_CHANGED");
                }
                if ("tenantId" in result) selection.current ??= {
                    imsOrgId: result.imsOrgId, tenantId: result.tenantId, connectionId: result.connectionId
                };
            }
            setContext(result);
            setNeedsRefresh(false);
            if (!result.disabled) {
                setError(new IntegrationError("This sign-in did not find a disabled connection. Return to sign in and review your account.",
                    "DELETION_CONTEXT_CHANGED"));
            }
        } catch (error) {
            if (controller.signal.aborted) return;
            setError(error);
            if (destructive) setNeedsRefresh(true);
            if (!destructive || !(error instanceof IntegrationError) ||
                !["NETWORK_ERROR", "INVALID_RESPONSE"].includes(error.code)) {
                setContext(undefined);
            }
        } finally {
            if (!controller.signal.aborted) setBusy(false);
            lock.current = false;
        }
    }
    const refresh = () => run(signal => getOrganizationDeletionContext(oauth, host, signal));
    const remove = () => {
        if (!administrator || needsRefresh) return;
        startAttempt.current ??= { idempotencyKey: crypto.randomUUID(), revision: administrator.revision };
        const attempt = startAttempt.current;
        return run(signal => startOrganizationDeletion(oauth, administrator, attempt, signal), true);
    };
    const proceed = () => {
        if (!administrator || needsRefresh) return;
        return run(signal => continueOrganizationDeletion(oauth, administrator, signal), true);
    };
    const leave = async () => {
        if (lock.current) return;
        lock.current = true;
        setBusy(true);
        setError(undefined);
        try { await onLeave(); }
        catch (error) { setError(error); }
        finally { lock.current = false; setBusy(false); }
    };
    return <OrganizationDisabledView host={host}
        systemAdmin={context?.disabled ? context.systemAdmin : undefined}
        organizationId={verified?.imsOrgId} job={verified?.deletion.job}
        consentRequired={administrator?.deletion.consentRequired}
        supported={Boolean(administrator?.deletion.supported) && !needsRefresh}
        busy={busy} error={error} onVerify={refresh} onRefresh={refresh}
        onDelete={remove} onContinue={proceed} onLeave={leave} />;
}
