import React, { useEffect, useRef, useState } from "react";
import { Button } from "@swc-react/button";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { AppEvent } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import type { ConnectionSettings } from "../config";
import { isPageExport, type VersionContext } from "../contracts/versioning";
import { ExpressService } from "../services/express";
import { errorMessage } from "../services/http";
import { DocumentReceipts, VersionGroups } from "../services/receipts";
import { VersioningClient } from "../services/versioning";
import { WorkfrontClient } from "../services/workfront";
import { reconnectBundle, type RecoveryBundle } from "../workflows/reconnect";
import { loadDocumentStatuses } from "../workflows/submission-history";
import LoadingIndicator from "./LoadingIndicator";

export default function ReconnectPreviousSubmissions({ sdk, settings, bundles, externalBusy, onOpen, onBusyChange, onDone }: {
    sdk: AddOnSDKAPI; settings: ConnectionSettings; bundles: RecoveryBundle[]; externalBusy: boolean;
    onOpen: (open: boolean) => void; onBusyChange: (busy: boolean) => void; onDone: (reconnected: boolean) => void;
}) {
    const [active, setActive] = useState<RecoveryBundle>();
    const [contexts, setContexts] = useState<Record<string, VersionContext>>({});
    const [errors, setErrors] = useState<Record<string, string>>({});
    const [mappings, setMappings] = useState<Record<string, string>>({});
    const [pages, setPages] = useState<{ id: string; title: string }[]>([]);
    const [busy, setBusy] = useState(false);
    const [error, setError] = useState("");
    const [concurrency, setConcurrency] = useState(1);
    const generation = useRef(0);
    const source = useRef("");
    const engaged = useRef(false);
    const callbacks = useRef({ onBusyChange, onOpen });
    callbacks.current = { onBusyChange, onOpen };
    useEffect(() => {
        const changed = () => {
            generation.current++;
            if (!engaged.current) return;
            engaged.current = false;
            setActive(undefined);
            setBusy(false);
            callbacks.current.onBusyChange(false);
            callbacks.current.onOpen(false);
        };
        sdk.app.on(AppEvent.documentIdAvailable, changed);
        return () => {
            generation.current++;
            sdk.app.off(AppEvent.documentIdAvailable, changed);
            if (engaged.current) {
                callbacks.current.onBusyChange(false);
                callbacks.current.onOpen(false);
            }
        };
    }, [sdk, settings]);

    async function review(bundle: RecoveryBundle) {
        if (bundle.blockedReason || busy || externalBusy) return;
        const current = ++generation.current;
        engaged.current = true;
        const isCurrent = () => current === generation.current;
        setActive(bundle); setContexts({}); setErrors({}); setError(""); setMappings({});
        setBusy(true); onBusyChange(true); onOpen(true);
        try {
            const sourceDocumentId = await sdk.app.document.id();
            if (!sourceDocumentId) throw new Error("Wait for the Express file to save.");
            source.current = sourceDocumentId;
            const limit = bundle.files.length > 1 ? (await new WorkfrontClient(settings).getStatusConcurrency()).perUser : 1;
            if (!isCurrent()) return;
            setConcurrency(limit);
            if (isPageExport(bundle.reference.recovery!.format)) {
                const description = await new ExpressService(sdk).describe(bundle.reference.recovery!.scope);
                if (!isCurrent()) return;
                setPages(description.pages.map(page => ({ id: page.id, title: page.title })));
                setMappings(Object.fromEntries(bundle.files.map(file => [file.receipt.documentId,
                    description.pages.some(page => page.id === file.pageId) ? file.pageId! : ""])));
            }
            const versions = new VersioningClient(settings);
            await loadDocumentStatuses({
                documentIds: bundle.files.map(file => file.receipt.documentId), concurrency: limit, isCurrent,
                load: id => versions.inspectAssociation(bundle.reference, bundle.files.find(file => file.receipt.documentId === id)!.receipt),
                onLoaded: (id, value) => setContexts(previous => ({ ...previous, [id]: value })),
                onError: (id, failure) => setErrors(previous => ({ ...previous, [id]: errorMessage(failure) }))
            });
        } catch (failure) { if (isCurrent()) setError(errorMessage(failure)); }
        finally { if (isCurrent()) { setBusy(false); onBusyChange(false); } }
    }

    async function restore() {
        if (!active || busy || externalBusy) return;
        const current = generation.current;
        setBusy(true); onBusyChange(true); setError("");
        try {
            await reconnectBundle({
                bundle: active, settings, reviewed: contexts, mappings, concurrency,
                versions: new VersioningClient(settings), receipts: new DocumentReceipts(sdk), groups: new VersionGroups(sdk),
                isCurrent: () => current === generation.current,
                ensureCurrent: async sourceDocumentId => {
                    if (current !== generation.current || sourceDocumentId !== source.current ||
                        await sdk.app.document.id() !== sourceDocumentId || current !== generation.current) {
                        throw new Error("The Express document or connection changed. Saved associations were kept.");
                    }
                }
            });
            if (current === generation.current) {
                engaged.current = false; setActive(undefined); onOpen(false); onDone(true);
            }
        } catch (failure) { if (current === generation.current) setError(`${errorMessage(failure)} Reconnection was not confirmed for the whole bundle. No Workfront files or approvals were created. Refresh or check again before retrying.`); }
        finally { if (current === generation.current) { setBusy(false); onBusyChange(false); } }
    }

    if (!bundles.length) return null;
    if (!active) return <div className="form-section">
        <h3>Previous Workfront connection</h3>
        <p>This file contains Workfront associations from a previous connection. They have not been connected to your current registration.</p>
        {bundles.map(bundle => <div className="result-card" key={`${bundle.reference.tenantConnection?.connectionId}:${bundle.reference.id}`}>
            <strong>Previous submission bundle</strong>
            {bundle.reference.recovery && <p>{bundle.reference.recovery.files.length + bundle.reference.recovery.excluded.length} documents</p>}
            {bundle.blockedReason ? <p role="status" className="hint">{bundle.blockedReason}</p> :
                <Button size="s" variant="secondary" disabled={externalBusy}
                    onClick={() => void review(bundle)}>Review and reconnect bundle</Button>}
        </div>)}
    </div>;
    const manifest = active.reference.recovery!;
    const ready = active.files.every(file => contexts[file.receipt.documentId] && !errors[file.receipt.documentId]);
    const projectMismatch = new Set(Object.values(contexts).map(context => context.projectId)).size > 1;
    const included = active.files.filter(file => !file.excluded);
    const pageIds = included.map(file => mappings[file.receipt.documentId]);
    const mappingReady = !isPageExport(manifest.format) || (pageIds.every(Boolean) && new Set(pageIds).size === pageIds.length);
    return <div className="form-section" role="group" aria-label="Reconnect previous bundle">
        <h3>Review previous submission bundle</h3>
        <p>Reconnect all {active.files.length} documents together. This restores integration tracking without uploading files or creating approvals.</p>
        <p className="hint">Every original document must be accessible. If any document cannot be verified, the entire bundle stays unconnected.</p>
        {busy && <LoadingIndicator label="Verifying bundle documents..." />}
        {error && <p role="alert" className="error">{error}</p>}
        {projectMismatch && <p role="alert" className="error">The documents no longer belong to one project. This bundle cannot be reconnected.</p>}
        <ul className="submission-status-list">{active.files.map(file => {
            const id = file.receipt.documentId;
            const context = contexts[id];
            return <li className="submission-status-row" key={id}>
                <strong>{context?.name || file.receipt.fileName}</strong>
                {context && <p>Workfront version: {context.version || "Not reported"} · {context.approvalExists ? context.status ?? "Approval status unavailable" : "No approval workflow"}</p>}
                {errors[id] && <p role="alert" className="error">{errors[id]}</p>}
                {file.excluded ? <p className="hint">Excluded from future version uploads, as in the original bundle.</p> :
                    isPageExport(manifest.format) && <label>Express page
                        <select disabled={busy || externalBusy} value={mappings[id] ?? ""} onChange={event => {
                            const value = event.target.value; setMappings(previous => ({ ...previous, [id]: value }));
                        }}>
                            <option value="">Confirm the source page</option>
                            {pages.map((page, index) => <option value={page.id} key={page.id}>{`Page ${index + 1}: ${page.title || "Untitled"}`}</option>)}
                        </select>
                    </label>}
            </li>;
        })}</ul>
        <div className="receipt-actions">
            <Button variant="accent" disabled={busy || externalBusy || !ready || !mappingReady || projectMismatch || Boolean(error)}
                onClick={() => void restore()}>Reconnect entire bundle</Button>
            <Button variant="secondary" disabled={busy || externalBusy} onClick={() => void review(active)}>Check again</Button>
            <Button variant="secondary" disabled={busy || externalBusy} onClick={() => {
                generation.current++; engaged.current = false; setActive(undefined); onOpen(false); onDone(false);
            }}>Cancel</Button>
        </div>
    </div>;
}
