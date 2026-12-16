import React from "react";
import { Button } from "@swc-react/button";
import { canContinueApproval, type SubmissionItem } from "../workflows/submit";
import SubmissionChecklist, { type PreparationPhase } from "./SubmissionChecklist";
import LoadingIndicator from "./LoadingIndicator";

const phaseLabels: Record<SubmissionItem["phase"], string> = {
    pending: "Not started",
    uploading: "Uploading to Workfront",
    attached: "Uploaded to Workfront",
    waiting: "Waiting for Frame.io synchronization",
    requesting: "Creating approval",
    submitted: "Submitted for approval",
    failed: "Action needed",
    unknown: "Confirmation needed"
};

type ReturnAction =
    | { onNewSubmission: () => void; onBackToHome?: never }
    | { onNewSubmission?: never; onBackToHome: () => void };

export default function SubmissionResults({
    items, busy, workfrontHost, projectName, onNewSubmission, onBackToHome, preparation = "ready", preparationError, onContinueApproval
}: {
    items: SubmissionItem[];
    busy: boolean;
    workfrontHost: string;
    projectName: string;
    preparation?: PreparationPhase;
    preparationError?: string;
    onContinueApproval?: (items: SubmissionItem[]) => void;
} & ReturnAction) {
    const complete = items.length > 0 && items.every(item => item.phase === "submitted");
    const needsAttention = Boolean(preparationError) || items.some(item => item.phase === "failed" || item.phase === "unknown") ||
        (!busy && items.some(item => item.phase === "pending"));
    const batches = items.length > 1 ? [items] : items.map(item => [item]);
    const continuable = items.every(item => item.phase === "submitted" || canContinueApproval(item))
        ? items.filter(canContinueApproval) : [];
    return <section className="submission-results" aria-labelledby="results-heading">
        <div className={`result-banner ${complete ? "success" : needsAttention ? "attention" : ""}`}>
            <p className="eyebrow">{busy ? "Sending your content" : complete ? "Submission complete" : "Submission status"}</p>
            <h2 id="results-heading">{busy ? "Submitting for approval" : complete ? "Sent for approval" : "Review your submission"}</h2>
            <p>{complete ? "Your content is attached and the approval workflow has been created." :
                needsAttention ? "Some steps are incomplete. Completed steps have been kept." :
                    "Keep this panel open while your content is submitted."}</p>
            <span className="hint">Project: {projectName}</span>
        </div>
        {busy && preparation === "ready" && !items.some(item =>
            item.phase === "uploading" || item.phase === "waiting" || item.phase === "requesting") &&
            <LoadingIndicator label={complete ? "Saving submission details..." : "Preparing submission..."} />}
        {items.length > 0 && preparationError && <p role="alert" className="error">{preparationError}</p>}
        {!items.length && <div className="result-card" aria-live="polite">
            <SubmissionChecklist preparation={preparation} preparationError={preparationError} workfrontHost={workfrontHost} />
            {preparationError && <p role="alert" className="error">{preparationError}</p>}
        </div>}
        <ul className="results" aria-live="polite">
            {batches.map(members => <li className="result-card" key={members[0]!.submissionId}>
                {members.length > 1 ? <>
                    <strong>{members.length} files in this submission</strong>
                    <SubmissionChecklist items={members} workfrontHost={workfrontHost} />
                </> : <>
                    <span className={`status-label ${members[0]!.phase}`}>{phaseLabels[members[0]!.phase]}</span>
                    <strong className="file-name">{members[0]!.fileName}</strong>
                    <SubmissionChecklist item={members[0]} workfrontHost={workfrontHost} />
                </>}
                {members.filter(item => item.message || item.receiptWarning || item.phase === "failed" || item.phase === "unknown").map(item =>
                <div key={item.submissionId} className="file-diagnostics">
                {members.length > 1 && <strong className="file-name">{item.fileName}</strong>}
                {item.message && <p role="alert" className="error">{item.document ? "Document attached. " : ""}{item.message}</p>}
                {item.receiptWarning && <p role="alert" className="error">{item.receiptWarning}</p>}
                {(item.phase === "failed" || item.phase === "unknown") &&
                    <details className="technical-details">
                        <summary>Technical details</summary>
                        <dl>
                            <dt>Submission</dt><dd>{item.submissionId}</dd>
                            {item.failedPhase && <><dt>Stopped step</dt><dd>{phaseLabels[item.failedPhase]}</dd></>}
                            {item.document && <><dt>Document version</dt><dd>{item.document.currentVersionID}</dd></>}
                            {item.frameSyncStatus !== undefined && <><dt>Frame.io sync status</dt>
                                <dd>{item.frameSyncStatus === null ? "Not reported (null)" : String(item.frameSyncStatus)}</dd></>}
                            {item.upload && <><dt>Transfer</dt><dd>{item.upload.transferId}</dd></>}
                            {item.upload?.uploadId && <><dt>Upload</dt><dd>{item.upload.uploadId}</dd></>}
                            {item.upload?.jobId && <><dt>Upload job</dt><dd>{item.upload.jobId}</dd></>}
                            {item.requestId && <><dt>Request</dt><dd>{item.requestId}</dd></>}
                        </dl>
                    </details>}
                </div>)}
            </li>)}
        </ul>
        {!busy && onContinueApproval && continuable.length > 0 && <div className="continue-approval">
            <Button type="button" variant="accent" onClick={() => onContinueApproval(continuable)}>Continue approval</Button>
            <p className="hint">Continues approvals using existing uploads. No new export or document is created, and uncertain requests are not retried automatically.</p>
        </div>}
        {!busy && <div className="new-submission">
            {needsAttention && items.length > 0 &&
                <p className="hint">Uploaded files are kept in Workfront. Check the project before submitting again to avoid duplicates.</p>}
            <Button type="button" variant="accent" onClick={onBackToHome ?? onNewSubmission}>
                {onBackToHome ? "Back to home" : "New submission"}
            </Button>
            <p className="hint">{onBackToHome
                ? "View the current version and approval status, or start a new review in another project."
                : "Each submission creates new files and approvals."}</p>
        </div>}
    </section>;
}
