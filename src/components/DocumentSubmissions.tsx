import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { AppEvent } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import type { ConnectionSettings } from "../config";
import type { ReceiptCollection, ReceiptContext, SubmissionReceipt } from "../contracts/receipts";
import { ApprovalProxyClient } from "../services/approval-proxy";
import { errorMessage, IntegrationError } from "../services/http";
import { DocumentReceipts } from "../services/receipts";
import LoadingIndicator from "./LoadingIndicator";

interface SubmissionStatus { text: string; error?: boolean; details?: string }

export function submissionLookupError(error: unknown): SubmissionStatus {
    const details = errorMessage(error);
    if (error instanceof IntegrationError) {
        if (["DOCUMENT_VERSION_NOT_FOUND", "WORKFRONT_NOT_FOUND", "HTTP_404"].includes(error.code)) {
            return { text: "This submission is unavailable. It may have been deleted or hidden by Workfront permissions. The saved link has been kept.",
                details: `${error.code}: ${details}` };
        }
        if (["UPSTREAM_PERMISSION_DENIED", "WORKFRONT_PERMISSION_DENIED", "HTTP_403"].includes(error.code)) {
            return { text: "Access to this submission is denied. The saved link has been kept.",
                details: `${error.code}: ${details}` };
        }
    }
    return { text: details, error: true };
}

export default function DocumentSubmissions({ sdk, settings, revision, onRefresh }: {
    sdk: AddOnSDKAPI; settings: ConnectionSettings | null; revision: number;
    onRefresh: () => void;
}) {
    const service = useMemo(() => new DocumentReceipts(sdk), [sdk]);
    const [collection, setCollection] = useState<ReceiptCollection>();
    const [copied, setCopied] = useState(false);
    const [error, setError] = useState("");
    const [context, setContext] = useState<ReceiptContext>();
    const [notice, setNotice] = useState("");
    const [checking, setChecking] = useState(false);
    const [confirming, setConfirming] = useState<string | null>(null);
    const [removing, setRemoving] = useState<string | null>(null);
    const generation = useRef(0);
    const [refresh, setRefresh] = useState(0);
    const [statuses, setStatuses] = useState<Record<string, SubmissionStatus>>({});
    useEffect(() => {
        const documentChanged = () => setRefresh(value => value + 1);
        sdk.app.on(AppEvent.documentIdAvailable, documentChanged);
        return () => sdk.app.off(AppEvent.documentIdAvailable, documentChanged);
    }, [sdk]);
    useEffect(() => {
        let cancelled = false;
        generation.current++;
        setError("");
        setNotice("");
        setCollection(undefined);
        setContext(undefined);
        setCopied(false);
        setConfirming(null);
        setRemoving(null);
        setChecking(true);
        async function load() {
            try {
                const value = await service.load();
                if (cancelled) return;
                setContext(value.context);
                setCollection(value.collection);
                setCopied(value.copied);
            } catch (error) {
                if (!cancelled) setError(errorMessage(error));
            } finally {
                if (!cancelled) setChecking(false);
            }
        }
        void load();
        return () => { cancelled = true; generation.current++; };
    }, [service, settings, refresh, revision]);
    useEffect(() => {
        let cancelled = false;
        setStatuses({});
        if (settings && collection && !checking) {
            const client = new ApprovalProxyClient(settings);
            for (const receipt of collection.receipts) {
                if (receipt.workfrontHost !== settings.workfrontHost) continue;
                client.getApproval(receipt.documentVersionId).then(context => {
                    if (!cancelled) setStatuses(previous => ({
                        ...previous, [receipt.submissionId]: { text: `${context.isApprovalActive ? "" : "Submitted version is no longer current. "}${
                            !context.approvalExists ? "No approval workflow found" :
                                context.status ? `Approval status: ${context.status}` : "Approval exists; current status unavailable"}` }
                    }));
                }).catch(error => {
                    if (!cancelled) setStatuses(previous => ({
                        ...previous, [receipt.submissionId]: submissionLookupError(error)
                    }));
                });
            }
        }
        return () => { cancelled = true; };
    }, [collection, settings, checking]);

    async function removeLink(receipt: SubmissionReceipt) {
        if (!context || removing || checking) return;
        const current = generation.current;
        setRemoving(receipt.submissionId);
        setError("");
        try {
            const remaining = await service.remove(context, [receipt]);
            if (generation.current === current) {
                setCollection(remaining);
                setConfirming(null);
                setNotice("The saved link was removed for everyone using this Express file. Workfront documents and approvals were not changed.");
            }
        } catch (error) {
            if (generation.current === current) setError(`The saved link could not be removed. ${errorMessage(error)}`);
        } finally {
            if (generation.current === current) setRemoving(null);
        }
    }

    if (checking) return <LoadingIndicator label="Loading saved submission links..." />;
    if (!collection?.receipts.length && !copied && !error && !notice) return null;
    return <details>
        <summary>Saved submission links and cleanup</summary>
        <section className="form-section" aria-labelledby="previous-submissions-heading">
        <div className="section-heading">
            <h2 id="previous-submissions-heading">Previous submissions</h2>
            <Button size="s" variant="secondary" disabled={checking || Boolean(removing)}
                onClick={onRefresh}>Refresh status</Button>
        </div>
        {error && <p role="alert" className="error">{error}</p>}
        {notice && <p role="status" className="hint">{notice}</p>}
        {copied && <p className="hint">This file contains submission metadata from a different Express document.
            Those links are not treated as submissions of this copy.</p>}
        {collection && <>
            <p className="hint">These links refer to exported snapshots, not subsequent Express edits.
                Approval status is checked when this list loads or is refreshed.</p>
            <ul className="results">
                {collection.receipts.map(receipt => {
                    const status = statuses[receipt.submissionId];
                    return <li className="result-card" key={receipt.submissionId}>
                        <strong className="file-name">{receipt.fileName}</strong>
                        <p className={`receipt-status${status?.error ? " error" : ""}${settings?.workfrontHost === receipt.workfrontHost && !status ? " submission-progress" : ""}`} role={status?.error ? "alert" : "status"}>
                            {settings?.workfrontHost === receipt.workfrontHost && !status &&
                                <ProgressCircle size="s" indeterminate label="Checking approval status" />}
                            {!settings ? "Connect to Workfront to check the current approval status." :
                                receipt.workfrontHost !== settings.workfrontHost ? `Connect to ${receipt.workfrontHost} to check approval status.` :
                                    status?.text ?? "Checking approval status..."}
                        </p>
                        <p className="hint">Submission date/time: <time dateTime={receipt.submittedAt}>{new Date(receipt.submittedAt).toLocaleString()}</time></p>
                        <a className="document-link" target="_blank" rel="noopener noreferrer"
                            href={`https://${receipt.workfrontHost}/document/${encodeURIComponent(receipt.documentId)}/overview`}>
                            View in Workfront
                        </a>
                        {status?.details && <details className="technical-details"><summary>Technical details</summary>
                            <p>{status.details}</p></details>}
                        {confirming === receipt.submissionId ? <div className="remove-receipt">
                            <p className="hint">Remove this saved link for everyone using this Express file?
                                This does not delete the Workfront document or cancel its approval.</p>
                            <div className="receipt-actions">
                                <Button size="s" variant="secondary" disabled={Boolean(removing)}
                                    onClick={() => void removeLink(receipt)}>
                                    {removing === receipt.submissionId && <ProgressCircle slot="icon" size="s" indeterminate label="Removing saved link" />}
                                    {removing ? "Removing..." : "Remove for everyone"}
                                </Button>
                                <Button size="s" variant="secondary" disabled={Boolean(removing)}
                                    onClick={() => setConfirming(null)}>Keep link</Button>
                            </div>
                        </div> : <div className="receipt-actions">
                            <Button size="s" variant="secondary" disabled={checking || Boolean(removing)}
                                onClick={() => setConfirming(receipt.submissionId)}>Remove saved link</Button>
                        </div>}
                    </li>;
                })}
            </ul>
            {collection.omitted > 0 && <p className="hint">Showing the most recent exports that fit in document metadata.
                {` ${collection.omitted} older receipts are no longer stored here.`}</p>}
        </>}
        </section>
    </details>;
}
