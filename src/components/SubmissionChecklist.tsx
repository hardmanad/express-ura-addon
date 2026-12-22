import React from "react";
import { ProgressCircle } from "@swc-react/progress-circle";
import type { SubmissionItem } from "../workflows/submit";

export type PreparationPhase = "validating" | "exporting" | "ready";
type StepState = "complete" | "active" | "pending" | "failed" | "unknown";
const steps = [
    { id: "validation", label: "Validate approval workflow" },
    { id: "export", label: "Export from Adobe Express" },
    { id: "upload", label: "Upload to Workfront" },
    { id: "frame", label: "Wait for Frame.io synchronization" },
    { id: "approval", label: "Create approval" }
];
const stateLabels: Record<StepState, string> = {
    complete: "Complete", active: "In progress", pending: "Waiting", failed: "Action needed", unknown: "Confirmation needed"
};

function StepIcon({ state, label }: { state: StepState; label: string }) {
    if (state === "active") return <ProgressCircle size="s" indeterminate label={`${label} in progress`} />;
    return <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="2"
        strokeLinecap="round" strokeLinejoin="round" aria-hidden="true">
        <circle cx="12" cy="12" r="9" />
        {state === "complete" ? <path d="m7.5 12 3 3 6-6" /> :
            state === "pending" ? <path d="M12 7v5l3 2" /> :
                state === "unknown" ? <path d="M9.5 9a2.5 2.5 0 0 1 5 0c0 2-2.5 2-2.5 4m0 3h.01" /> :
                    <path d="m9 9 6 6m0-6-6 6" />}
    </svg>;
}

function needsFrame(item: SubmissionItem) {
    return item.phase !== "submitted" &&
        (item.frameWaitRequired || item.phase === "waiting" || item.failedPhase === "waiting");
}

function stepState(index: number, item: SubmissionItem | undefined, preparation: PreparationPhase, busy: boolean, preparationError?: string): StepState {
    const failed = Boolean(preparationError) || item?.phase === "failed" || item?.phase === "unknown";
    let current = preparation === "validating" ? 0 : preparation === "exporting" ? 1 : 2;
    if (preparation === "ready" && item) {
        const phase = item.phase === "failed" || item.phase === "unknown" ?
            item.failedPhase ?? (item.document ? item.phase === "unknown" ? "requesting" : "waiting" : "uploading") : item.phase;
        const currentStep = phase === "requesting" || phase === "attached" ? "approval" : phase === "waiting" ? "frame" : "upload";
        current = phase === "submitted" ? steps.length : steps.findIndex(step => step.id === currentStep);
    }
    return index < current ? "complete" : index > current ? "pending" :
        failed ? item?.phase === "unknown" ? "unknown" : "failed" :
            preparation === "ready" && (((!item || item.phase === "pending") && !busy) || item?.phase === "attached") ? "pending" : "active";
}

export default function SubmissionChecklist({ item, items, busy, preparation = "ready", preparationError, workfrontHost }: {
    item?: SubmissionItem; items?: SubmissionItem[]; busy: boolean; preparation?: PreparationPhase; preparationError?: string; workfrontHost: string;
}) {
    const members = items?.length ? items : item ? [item] : [];
    const grouped = members.length > 1;
    return <ol className="submission-checklist" aria-label="Submission steps">
        {steps.map((step, index) => {
            if (step.id === "frame" && !members.some(needsFrame)) return null;
            const relevant = step.id === "frame" ? members.filter(needsFrame) : members;
            const states = relevant.length ? relevant.map(member => stepState(index, member, preparation, busy, preparationError)) :
                [stepState(index, undefined, preparation, busy, preparationError)];
            const state: StepState = states.includes("active") ? "active" : states.includes("unknown") ? "unknown" :
                states.includes("failed") ? "failed" : states.every(value => value === "complete") ? "complete" : "pending";
            return <li key={step.id} className={`checklist-step ${state}`} data-step={step.id} data-state={state}
                aria-current={state === "active" ? "step" : undefined}>
                <span className="checklist-icon"><StepIcon state={state} label={step.label} /></span>
                <div className="checklist-content">
                    <span className="checklist-label">{step.label}</span>
                    <span className="visually-hidden">{`: ${stateLabels[state]}`}</span>
                    {(state === "failed" || state === "unknown") && <span className="checklist-state">{stateLabels[state]}</span>}
                    {step.id === "upload" && grouped && <ul className="submission-file-list" aria-label="Submission files">
                        {members.map(member => {
                            const uploadState = stepState(2, member, preparation, busy, preparationError);
                            return <li className={`submission-file-row ${uploadState}`} key={member.submissionId}>
                                <span className="file-check"><StepIcon state={uploadState === "active" ? "pending" : uploadState} label={member.fileName} /></span>
                                <div>
                                    {member.document ? <a className="file-name" target="_blank" rel="noopener noreferrer"
                                        href={`https://${workfrontHost}/document/${encodeURIComponent(member.document.ID)}/overview`}>{member.fileName}</a> :
                                        <span className="file-name">{member.fileName}</span>}
                                    <span className={uploadState === "active" ? "hint" : "visually-hidden"}>{stateLabels[uploadState]}</span>
                                </div>
                            </li>;
                        })}
                    </ul>}
                    {step.id === "upload" && item?.document && <a className="document-link" target="_blank" rel="noopener noreferrer"
                        href={`https://${workfrontHost}/document/${encodeURIComponent(item.document.ID)}/overview`}>View in Workfront</a>}
                    {step.id === "approval" && item?.approval && <p className="hint approval-status">Approval status: {item.approval.status}</p>}
                    {step.id === "approval" && grouped && <p className="hint approval-status">
                        {members.filter(member => member.phase === "submitted").length} of {members.length} approvals created
                    </p>}
                </div>
            </li>;
        })}
    </ol>;
}
