import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { AppEvent } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import type { ConnectionSettings } from "../config";
import type { ApprovalTemplate, TemplateSummary } from "../contracts/approvals";
import type { SubmissionReceipt } from "../contracts/receipts";
import { isPageExport, type SubmissionGroup, type VersionContext } from "../contracts/versioning";
import { ApprovalProxyClient } from "../services/approval-proxy";
import { ExpressService } from "../services/express";
import { errorMessage } from "../services/http";
import { DocumentReceipts, VersionGroups } from "../services/receipts";
import { VersioningClient } from "../services/versioning";
import { WorkfrontClient } from "../services/workfront";
import { canRecallTogether, planVersionUpdate, recallGroupApprovals, resumeVersionGroup, submitVersionGroup } from "../workflows/versioning";
import { loadSubmissionHistory } from "../workflows/submission-history";
import type { SubmissionItem } from "../workflows/submit";
import SubmissionResults from "./SubmissionResults";
import LoadingIndicator from "./LoadingIndicator";

export function MultiPageNotice({ multiPage, aggregate = false }: { multiPage: boolean; aggregate?: boolean }) {
    if (!multiPage) return null;
    return <p className="hint" role="note">{aggregate
        ? "The new version includes the current exported pages/scenes. Earlier Workfront versions remain available."
        : "Existing pages will be uploaded as new versions. Added pages will create new Workfront documents. Removed pages will be excluded from this updated submission, but their existing Workfront documents and approvals will be kept."}</p>;
}

export function VersionActions({ context, busy, onRecall }: {
    context: VersionContext; busy: boolean; onRecall?: () => void;
}) {
    return <div className="version-status">
        <p role="status">
            {context.version && <><strong>Workfront Version:</strong> {context.version}<br /></>}
            <strong>Approval Status:</strong> {context.approvalExists ? context.status ?? "unavailable" : "No pending approval"}
        </p>
        {onRecall && context.blockedReason && <p className="hint error">{context.blockedReason}</p>}
        {onRecall && context.pending && context.canRecall && <Button size="s" variant="secondary" disabled={busy} onClick={onRecall}>Recall Approval</Button>}
    </div>;
}

export function GroupRecallActions({ group, contexts, busy, onRecall }: {
    group: SubmissionGroup; contexts: (VersionContext | undefined)[]; busy: boolean; onRecall: () => void;
}) {
    const pending = contexts.filter(context => context?.pending);
    if (group.attempt && group.attempt.state !== "completed") return null;
    const blocking = contexts.find(context => context && !context.pending && !context.canAddVersion)?.blockedReason;
    if (!pending.length) return blocking ? <p className="hint error">{blocking}</p> : null;
    return <div className="version-group-actions">
        <p className="hint error">{blocking ?? (contexts.length > 1
            ? "All pending approvals must be recalled before another version of this submission can be uploaded."
            : "The current approval requester must recall approval before another version can be uploaded.")}</p>
        {canRecallTogether(contexts) ? <div className="receipt-actions">
            <Button size="s" variant="secondary" disabled={busy} onClick={onRecall}>
                {contexts.length > 1 ? "Recall all approvals" : "Recall Approval"}
            </Button>
        </div> : <p className="hint">Every file must be ready or have a pending approval you are authorized to recall.</p>}
    </div>;
}

export default function SubmissionVersions({ sdk, settings, revision, onOpen, onChanged, onHistoryLoaded }: {
    sdk: AddOnSDKAPI; settings: ConnectionSettings | null; revision: number;
    onOpen: (open: boolean) => void; onChanged: () => void;
    onHistoryLoaded?: (hasSubmissions: boolean) => void;
}) {
    const versions = useMemo(() => settings ? new VersioningClient(settings) : undefined, [settings]);
    const groups = useMemo(() => new VersionGroups(sdk), [sdk]);
    const receipts = useMemo(() => new DocumentReceipts(sdk), [sdk]);
    const express = useMemo(() => new ExpressService(sdk), [sdk]);
    const [saved, setSaved] = useState<SubmissionGroup[]>([]);
    const [legacy, setLegacy] = useState<SubmissionReceipt[]>([]);
    const [contexts, setContexts] = useState<Record<string, VersionContext>>({});
    const [contextErrors, setContextErrors] = useState<Record<string, string>>({});
    const [selected, setSelected] = useState<SubmissionGroup>();
    const [description, setDescription] = useState<Awaited<ReturnType<ExpressService["describe"]>>>();
    const [templates, setTemplates] = useState<TemplateSummary[]>([]);
    const [choices, setChoices] = useState<Record<string, string>>({});
    const [plan, setPlan] = useState<ReturnType<typeof planVersionUpdate>>();
    const [recall, setRecall] = useState<{ group: SubmissionGroup; contexts: VersionContext[] }>();
    const [adopting, setAdopting] = useState(false);
    const [mappings, setMappings] = useState<Record<string, string>>({});
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [busy, setBusy] = useState(false);
    const [historyLoading, setHistoryLoading] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const [items, setItems] = useState<SubmissionItem[]>();
    const generation = useRef(0);
    const lock = useRef(false);
    useEffect(() => {
        const changed = () => {
            generation.current++;
            setSelected(undefined);
            setAdopting(false);
            setItems(undefined);
            setPlan(undefined);
            setRecall(undefined);
            setNotice("");
            onHistoryLoaded?.(false);
            setRefresh(value => value + 1);
            if (!lock.current) onOpen(false);
        };
        sdk.app.on(AppEvent.documentIdAvailable, changed);
        return () => sdk.app.off(AppEvent.documentIdAvailable, changed);
    }, [sdk, onOpen, onHistoryLoaded]);
    useEffect(() => {
        let cancelled = false;
        const reload = async () => {
            const current = ++generation.current;
            setError("");
            setContexts({});
            setContextErrors({});
            setSaved([]);
            setLegacy([]);
            if (!settings || !versions) {
                setHistoryLoading(false);
                onHistoryLoaded?.(false);
                return;
            }
            setHistoryLoading(true);
            try {
                const { history, groups: loaded, failures, changed } = await loadSubmissionHistory({
                    settings, receipts, groups, versions, workfront: new WorkfrontClient(settings),
                    ensureCurrent: async sourceDocumentId => {
                        const actual = await sdk.app.document.id();
                        if (cancelled || current !== generation.current || actual !== sourceDocumentId) {
                            throw new Error("The Express document or selected submission changed.");
                        }
                    }
                });
                if (cancelled || current !== generation.current) return;
                setSaved(loaded);
                if (failures.length) setError(failures.join(" "));
                const linked = new Set(loaded.flatMap(group => [...group.files, ...(group.excluded ?? [])].map(file => file.documentId)));
                const unlinked = (history.collection?.receipts ?? []).filter(file => file.workfrontHost === settings.workfrontHost && !linked.has(file.documentId));
                setLegacy(unlinked);
                onHistoryLoaded?.(loaded.some(group => group.files.length > 0 || Boolean(group.excluded?.length)) || unlinked.length > 0);
                for (const documentId of new Set(loaded.flatMap(group => group.files.map(file => file.documentId)))) {
                    try {
                        const context = await versions.context(documentId);
                        if (!cancelled && current === generation.current) setContexts(previous => ({ ...previous, [documentId]: context }));
                    } catch (error) {
                        if (!cancelled && current === generation.current) setContextErrors(previous => ({ ...previous, [documentId]: errorMessage(error) }));
                    }
                }
                if (changed && !failures.length) onChanged();
            } catch (error) {
                if (!cancelled && current === generation.current) setError(`Submission history could not be loaded. ${errorMessage(error)}`);
            } finally {
                if (!cancelled && current === generation.current) setHistoryLoading(false);
            }
        };
        void reload();
        return () => { cancelled = true; generation.current++; };
    }, [groups, receipts, settings, versions, sdk, revision, refresh, onHistoryLoaded]);

    async function prepare(group: SubmissionGroup) {
        if (!versions || !settings || lock.current) return;
        setError("");
        setNotice("");
        setSelected(group);
        setItems(undefined);
        setPlan(undefined);
        setChoices({});
        onOpen(true);
        setBusy(true);
        lock.current = true;
        const currentGeneration = ++generation.current;
        try {
            if (group.sourceDocumentId !== await sdk.app.document.id()) throw new Error("This group belongs to another Express document.");
            const current = await express.describe("entireDocument");
            if (current.hasMotion && (group.format !== "mp4" || group.scope !== "entireDocument")) {
                throw new Error("This document now requires an entire-document MP4 export. Use New submission instead of converting existing image documents.");
            }
            const nextPlan = planVersionUpdate(group, current.pages.map(page => page.id));
            const available = await new ApprovalProxyClient(settings).listTemplates();
            const nextContexts: Record<string, VersionContext> = {};
            const targets = new Map(group.files.map(file => [file.documentId, file]));
            for (const entry of nextPlan.included) {
                if (entry.previous) targets.set(entry.previous.documentId, entry.previous);
            }
            for (const file of targets.values()) nextContexts[file.documentId] = await versions.context(file.documentId);
            if (group.sourceDocumentId !== await sdk.app.document.id()) throw new Error("The Express document changed.");
            if (currentGeneration !== generation.current) return;
            setDescription(current);
            setPlan(nextPlan);
            setTemplates(available);
            setContexts(previous => ({ ...previous, ...nextContexts }));
            setContextErrors(previous => Object.fromEntries(Object.entries(previous).filter(([id]) => !nextContexts[id])));
            setChoices(Object.fromEntries(nextPlan.included.map(entry => [
                entry.artifactId, available.some(template => template.templateId === entry.previous?.templateId) ? entry.previous!.templateId : ""
            ])));
        } catch (error) {
            if (currentGeneration === generation.current) setError(errorMessage(error));
        } finally {
            lock.current = false; setBusy(false);
            if (currentGeneration !== generation.current) onOpen(false);
        }
    }

    async function performRecall() {
        if (!versions || !recall || lock.current) return;
        lock.current = true;
        setBusy(true);
        setError("");
        setNotice("");
        const current = ++generation.current;
        try {
            const result = await recallGroupApprovals({
                group: recall.group, expected: recall.contexts, versions,
                ensureCurrent: async () => {
                    const actual = await sdk.app.document.id();
                    if (current !== generation.current || actual !== recall.group.sourceDocumentId) {
                        throw new Error("The Express document or selected submission changed.");
                    }
                }
            });
            if (current !== generation.current) return;
            const targets = new Set(recall.contexts.map(context => context.documentId));
            setContexts(previous => ({
                ...Object.fromEntries(Object.entries(previous).filter(([id]) => !targets.has(id))), ...result.contexts
            }));
            setContextErrors(previous => ({
                ...Object.fromEntries(Object.entries(previous).filter(([id]) => !targets.has(id))), ...result.errors
            }));
            setRecall(undefined);
            if (result.failure) setError(`Group recall is incomplete. Some approvals may already be recalled. ${result.failure}`);
            else setNotice("All pending approvals are cleared. You can now submit a new version.");
        } catch (error) {
            if (current === generation.current) {
                setError(errorMessage(error));
                setRecall(undefined);
            }
        } finally {
            lock.current = false; setBusy(false);
            if (current !== generation.current) onOpen(false);
        }
    }

    async function submit() {
        if (!versions || !settings || !selected || !plan || !description || lock.current) return;
        lock.current = true;
        setBusy(true);
        setError("");
        const currentGeneration = ++generation.current;
        try {
            if (selected.sourceDocumentId !== await sdk.app.document.id()) throw new Error("The Express document changed.");
            const fresh = await versions.getGroup(selected.id);
            if (fresh.revision !== selected.revision) throw new Error("This submission changed in another panel. Return to history and refresh.");
            for (const file of recallFiles) {
                const state = await versions.context(file.documentId);
                if (!state.canAddVersion || state.documentVersionId !== file.documentVersionId) {
                    throw new Error(state.blockedReason ?? "Every file in this submission must be confirmed ready before updating the group.");
                }
            }
            const approvalClient = new ApprovalProxyClient(settings);
            const selectedTemplates: Record<string, ApprovalTemplate> = {};
            for (const entry of plan.included) {
                if (!choices[entry.artifactId]) throw new Error("Select an approval template for each included file.");
                selectedTemplates[entry.artifactId] = await approvalClient.getTemplate(choices[entry.artifactId]!);
            }
            const receiptContext = (await receipts.load()).context;
            const files = await express.exportFiles(selected.format, selected.scope,
                selected.scope === "currentPage" && plan.included[0]?.pageId ? [plan.included[0].pageId] : undefined);
            const latest = await express.describe("entireDocument");
            if (latest.pages.map(page => page.id).join("\0") !== description.pages.map(page => page.id).join("\0") ||
                selected.sourceDocumentId !== await sdk.app.document.id()) throw new Error("Express pages changed during export. Review the update again.");
            const result = await submitVersionGroup({
                group: { ...selected, pageCount: description.documentPageCount }, plan, files, templates: selectedTemplates,
                versions, groups, workfrontHost: settings.workfrontHost, workfront: new WorkfrontClient(settings), approvals: approvalClient,
                onUpdate: value => { if (currentGeneration === generation.current) setItems(value); },
                onDocumentAttached: async item => {
                    if (!item.document) throw new Error("The Workfront version is missing.");
                    await receipts.record(receiptContext, {
                        submissionId: item.submissionId, documentId: item.document.ID,
                        documentVersionId: item.document.currentVersionID, workfrontHost: settings.workfrontHost,
                        fileName: item.fileName, submittedAt: new Date().toISOString(), format: selected.format, scope: selected.scope
                    });
                }
            });
            if (currentGeneration === generation.current) setSelected(result);
        } catch (error) {
            if (currentGeneration === generation.current) setError(errorMessage(error));
        } finally {
            lock.current = false; setBusy(false);
            if (currentGeneration !== generation.current) onOpen(false);
        }
    }

    async function startAdoption() {
        setError("");
        setNotice("");
        setBusy(true);
        setAdopting(true);
        setMappings({});
        onOpen(true);
        try { setDescription(await express.describe("entireDocument")); }
        catch (error) { setError(errorMessage(error)); }
        finally { setBusy(false); }
    }
    async function adopt() {
        if (!versions || !settings || !description || lock.current) return;
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            const chosen = legacy.filter(file => Boolean(mappings[file.submissionId]));
            if (!chosen.length) throw new Error("Map at least one saved submission.");
            if (new Set(chosen.map(file => file.documentId)).size !== chosen.length ||
                new Set(chosen.map(file => file.format)).size !== 1 || new Set(chosen.map(file => file.scope)).size !== 1 ||
                (chosen.length > 1 && (!isPageExport(chosen[0]!.format) || chosen[0]!.scope !== "entireDocument"))) {
                throw new Error("Choose one relationship per Workfront document, with matching format/scope. Aggregate files must be set up separately.");
            }
            const pageMappings = chosen.map(file => mappings[file.submissionId]);
            if (new Set(pageMappings).size !== pageMappings.length && chosen.length > 1) throw new Error("Each mapped page must have a different Workfront document.");
            const files = [];
            let projectId = "";
            for (const file of chosen) {
                const context = await versions.context(file.documentId);
                if (context.documentVersionId !== file.documentVersionId) throw new Error("A selected receipt is not the latest Workfront version. Use its newer saved receipt or verify the target in Workfront.");
                if (projectId && projectId !== context.projectId) throw new Error("All selected documents must belong to one project.");
                projectId = context.projectId;
                files.push({
                    artifactId: crypto.randomUUID(),
                    ...(mappings[file.submissionId] !== "aggregate" ? { pageId: mappings[file.submissionId] } : {}),
                    documentId: file.documentId, documentVersionId: file.documentVersionId, fileName: file.fileName,
                    templateId: context.templateId ?? "unknown", submissionId: file.submissionId
                });
            }
            const sourceDocumentId = await sdk.app.document.id();
            if (!sourceDocumentId) throw new Error("Wait for the Express document to save.");
            const group = await versions.saveGroup({
                id: crypto.randomUUID(), sourceDocumentId, projectId, projectName: "Existing Workfront project",
                format: chosen[0]!.format, scope: chosen[0]!.scope,
                pageCount: description.documentPageCount, revision: 0, files
            });
            await groups.remember(group, settings.workfrontHost);
            setAdopting(false);
            lock.current = false;
            await prepare(group);
        } catch (error) { setError(errorMessage(error)); } finally { lock.current = false; setBusy(false); }
    }
    async function recover(group: SubmissionGroup) {
        if (!versions || !settings || lock.current) return;
        lock.current = true;
        setBusy(true);
        setError("");
        try {
            if (group.sourceDocumentId !== await sdk.app.document.id()) throw new Error("The Express document changed.");
            const current = await versions.getGroup(group.id);
            if (current.revision !== group.revision) throw new Error("This update changed. Refresh its saved progress first.");
            const approvals = new ApprovalProxyClient(settings);
            const selectedTemplates: Record<string, ApprovalTemplate> = {};
            for (const entry of current.attempt?.items ?? []) {
                selectedTemplates[entry.artifactId] = await approvals.getTemplate(entry.templateId);
            }
            const receiptContext = (await receipts.load()).context;
            const result = await resumeVersionGroup({
                group: current, versions, groups, workfrontHost: settings.workfrontHost,
                templates: selectedTemplates, workfront: new WorkfrontClient(settings), approvals,
                onUpdate: setItems,
                onDocumentAttached: async item => {
                    if (!item.document) throw new Error("The Workfront version is missing.");
                    await receipts.record(receiptContext, {
                        submissionId: item.submissionId, documentId: item.document.ID,
                        documentVersionId: item.document.currentVersionID, workfrontHost: settings.workfrontHost,
                        fileName: item.fileName, submittedAt: new Date().toISOString(), format: current.format, scope: current.scope
                    });
                },
                exportRemaining: async entries => {
                    const before = await express.describe("entireDocument");
                    if (current.sourceDocumentId !== await sdk.app.document.id() ||
                        (before.hasMotion && (current.format !== "mp4" || current.scope !== "entireDocument"))) {
                        throw new Error("The Express document or its export layout changed.");
                    }
                    const expected = current.attempt!.items.map(item => item.pageId);
                    if (isPageExport(current.format) && (expected.some(pageId => !before.pages.some(page => page.id === pageId)) ||
                        (current.scope === "entireDocument" && before.pages.length !== expected.length))) {
                        throw new Error("Restore the update's original page set before resuming. No files were uploaded.");
                    }
                    const files = await express.exportFiles(current.format, current.scope,
                        entries.every(entry => entry.pageId) ? entries.map(entry => entry.pageId!) : undefined);
                    const after = await express.describe("entireDocument");
                    if (current.sourceDocumentId !== await sdk.app.document.id() ||
                        before.pages.map(page => page.id).join("\0") !== after.pages.map(page => page.id).join("\0")) {
                        throw new Error("The Express pages changed during export. No files were uploaded.");
                    }
                    return files;
                }
            });
            setNotice(result.attempt?.state === "completed" ? "The update is complete. Previously attached files were not uploaded again."
                : "The update still needs attention. Check its saved progress before continuing.");
            setRefresh(value => value + 1);
        } catch (error) { setError(errorMessage(error)); } finally { lock.current = false; setBusy(false); }
    }
    function close() {
        if (lock.current || busy) return;
        setSelected(undefined);
        setAdopting(false);
        setItems(undefined);
        setPlan(undefined);
        setRecall(undefined);
        setNotice("");
        onOpen(false);
        onChanged();
    }
    const recallFiles = selected ? [...new Map([
        ...selected.files, ...(plan?.included.flatMap(entry => entry.previous ? [entry.previous] : []) ?? [])
    ].map(file => [file.documentId, file])).values()] : [];
    const blocked = recallFiles.some(file => !contexts[file.documentId]?.canAddVersion) || plan?.included.some(entry => entry.previous &&
        (!contexts[entry.previous.documentId]?.canAddVersion ||
         contexts[entry.previous.documentId]?.documentVersionId !== entry.previous.documentVersionId));
    if (!settings) return null;
    if (!saved.length && !legacy.length && !selected && !adopting && !error) {
        return historyLoading ? <LoadingIndicator label="Loading saved submissions..." /> : null;
    }
    if (settings.workfrontTokenType !== "Bearer") return error ? <p role="alert" className="error">{error}</p> : null;
    return <section className="form-section" aria-labelledby="version-updates-heading">
        <div className="section-heading"><h2 id="version-updates-heading">Version updates</h2>
            {!selected && !adopting && <Button size="s" variant="secondary" disabled={busy || historyLoading} onClick={() => setRefresh(value => value + 1)}>Refresh status</Button>}
        </div>
        {error && <p role="alert" className="error">{error}</p>}
        {notice && <p role="status">{notice}</p>}
        {busy && !selected && !adopting && !recall && <LoadingIndicator label="Resuming saved submission..." />}
        {recall && <div className="result-card" role="group" aria-label="Confirm recall">
            <p>Recall all pending approvals for this submission?</p>
            <ul>{recall.contexts.filter(context => context.pending).map(context =>
                <li key={context.documentId}>{context.name}{context.version ? `, version ${context.version}` : ""}</li>)}</ul>
            <p className="hint">This stops the pending reviews without uploading files. Workfront recalls each approval separately; if one fails,
                some may already be recalled. New versions stay blocked until every file is confirmed ready.</p>
            <div className="receipt-actions">
                <Button variant="secondary" disabled={busy} onClick={() => setRecall(undefined)}>Keep approval</Button>
                <Button variant="accent" disabled={busy} onClick={() => void performRecall()}>
                    {busy && <ProgressCircle slot="icon" size="s" indeterminate label="Recalling approvals" />}
                    {busy ? "Recalling approvals..." :
                    recall.contexts.length > 1 ? "Recall all approvals" : "Recall Approval"}</Button>
            </div>
        </div>}
        {adopting ? <>
            <h3>Set up version updates</h3>
            {busy && <LoadingIndicator label="Preparing version updates..." />}
            <p className="hint">Explicitly map the saved files to their source pages. Unmapped files will not be included. This does not recall or change Workfront content.</p>
            {legacy.map(file => <label key={file.submissionId} className="form-section">{file.fileName}
                <select disabled={busy} value={mappings[file.submissionId] ?? ""} onChange={event => {
                    const value = event.target.value;
                    setMappings(previous => ({ ...previous, [file.submissionId]: value }));
                }}>
                    <option value="">Do not include</option>
                    {!isPageExport(file.format) && file.scope === "entireDocument"
                        ? <option value="aggregate">Entire document</option>
                        : description?.pages.map((page, index) => <option key={page.id} value={page.id}>{`Page ${index + 1}: ${page.title || "Untitled"}`}</option>)}
                </select>
            </label>)}
            <div className="receipt-actions">
                <Button variant="accent" disabled={busy} onClick={() => void adopt()}>Confirm mappings</Button>
                <Button variant="secondary" disabled={busy} onClick={close}>Cancel</Button>
            </div>
        </> : selected ? <>
            <h3>{items ? "Version update results" : "Review version update"}</h3>
            <p>{selected.projectName} · {selected.format.toUpperCase()}</p>
            {items ? <SubmissionResults items={items} busy={busy} workfrontHost={settings.workfrontHost}
                projectName={selected.projectName} onBackToHome={close} /> : <>
                <MultiPageNotice multiPage={selected.pageCount > 1 || (description?.documentPageCount ?? 0) > 1}
                    aggregate={!isPageExport(selected.format)} />
                {selected.attempt && selected.attempt.state !== "completed" && <p role="alert" className="error">
                    This group has an unfinished update. Return to history and check its saved progress before another upload.</p>}
                <p className="hint">The project, export format and page scope stay fixed. Use New submission to choose a different destination or export layout.</p>
                <div className="result-card">
                {busy && !recall && <LoadingIndicator label={plan
                    ? "Preparing files for upload..."
                    : "Loading file details and approval templates..."} />}
                <ul className="submission-status-list">{plan?.included.map((entry, index) => {
                    const context = entry.previous ? contexts[entry.previous.documentId] : undefined;
                    return <li className="submission-status-row" key={entry.artifactId}>
                        <strong>{entry.previous?.fileName ?? `New file ${index + 1}`}</strong>
                        <p>{entry.previous ? "Add a new version" : "Create a new document"}</p>
                        {context && <VersionActions context={context} busy={busy} />}
                        {entry.previous && contextErrors[entry.previous.documentId] && <p role="alert" className="error">{contextErrors[entry.previous.documentId]}</p>}
                        {entry.previous && context && context.documentVersionId !== entry.previous.documentVersionId &&
                            <p className="error">This saved version is no longer current. Verify the newer Workfront version before updating.</p>}
                        <label htmlFor={`version-template-${entry.artifactId}`}>Approval template</label>
                        <select id={`version-template-${entry.artifactId}`} value={choices[entry.artifactId] ?? ""} disabled={busy}
                            onChange={event => { const value = event.target.value; setChoices(previous => ({ ...previous, [entry.artifactId]: value })); }}>
                            <option value="">Select an approval template</option>
                            {templates.map(template => <option key={template.templateId} value={template.templateId}>{template.name}</option>)}
                        </select>
                    </li>;
                })}</ul>
                <GroupRecallActions group={selected} contexts={recallFiles.map(file => contexts[file.documentId])} busy={busy}
                    onRecall={() => setRecall({ group: selected, contexts: recallFiles.flatMap(file =>
                        contexts[file.documentId] ? [contexts[file.documentId]!] : []) })} />
                </div>
                {plan && <p className="hint">{plan.included.filter(entry => entry.previous).length} existing files updated,
                    {` ${plan.included.filter(entry => !entry.previous).length} added, ${plan.removed.length} excluded.`}</p>}
                {plan?.removed.map(file => <p className="hint" key={file.artifactId}>{file.fileName}: not included in this update; unchanged in Workfront.</p>)}
                <div className="receipt-actions">
                    <Button variant="accent" disabled={busy || !plan || !plan.included.length || blocked ||
                        plan.included.some(entry => !choices[entry.artifactId]) || Boolean(selected.attempt && selected.attempt.state !== "completed")}
                        onClick={() => void submit()}>{busy ? "Preparing update..." : "Submit updated files for approval"}</Button>
                    <Button variant="secondary" disabled={busy} onClick={close}>Back to home</Button>
                </div>
            </>}
        </> : <>
            {saved.length === 0 && <p className="hint">Submit a file or set up existing saved links to upload later edits as new Workfront versions.</p>}
            <ul className="results">{saved.map(group => <li className="result-card" key={group.id}>
                <strong>{group.projectName}</strong><p>{group.files.length} files · {group.format.toUpperCase()}</p>
                <ul className="submission-status-list">{group.files.map(file => {
                    const context = contexts[file.documentId];
                    return <li key={file.artifactId} className="submission-status-row">
                        <a className="file-name" target="_blank" rel="noopener noreferrer"
                            href={`https://${settings.workfrontHost}/document/${encodeURIComponent(file.documentId)}/overview`}>{file.fileName}</a>
                        {context ? <VersionActions context={context} busy={busy} /> :
                            contextErrors[file.documentId] ? <p role="alert" className="error">{contextErrors[file.documentId]}</p> :
                                <LoadingIndicator label="Checking status..." />}
                    </li>;
                })}</ul>
                <GroupRecallActions group={group} contexts={group.files.map(file => contexts[file.documentId])} busy={busy}
                    onRecall={() => setRecall({ group, contexts: group.files.flatMap(file =>
                        contexts[file.documentId] ? [contexts[file.documentId]!] : []) })} />
                {Boolean(group.excluded?.length) && <details className="technical-details"><summary>Files not included in the latest update</summary>
                    {group.excluded!.map(file => <p key={file.artifactId}>
                        <a target="_blank" rel="noopener noreferrer" href={`https://${settings.workfrontHost}/document/${encodeURIComponent(file.documentId)}/overview`}>{file.fileName}</a>
                        {" — unchanged in Workfront, including any existing approval."}
                    </p>)}
                </details>}
                <div className="receipt-actions">
                {group.attempt && group.attempt.state !== "completed" ? <>
                    <p role="alert" className="hint">This update is incomplete. Do not upload another copy.</p>
                    <p className="hint">Resume checks existing uploads, continues their approvals, and exports only unfinished files using the current Express content. Confirmed uploads will not be repeated.</p>
                    <Button size="s" variant="secondary" disabled={busy} onClick={() => void recover(group)}>Resume unfinished update</Button>
                </> : <Button size="s" variant="secondary" disabled={busy} onClick={() => void prepare(group)}>
                    Submit new version
                </Button>}
                </div>
            </li>)}</ul>
            {legacy.length > 0 && <Button size="s" variant="secondary" disabled={busy} onClick={() => void startAdoption()}>Set up version updates for existing submissions</Button>}
        </>}
    </section>;
}
