import React, { useEffect, useMemo, useRef, useState } from "react";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { AppEvent } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import { SERVICE_MODE, type ConnectionSettings } from "../config";
import type { ApprovalTemplate, TemplateSummary } from "../contracts/approvals";
import { receiptMatchesConnection, type SubmissionReceipt, type ReceiptContext } from "../contracts/receipts";
import { isPageExport, type SubmissionGroup, type VersionContext, type GroupReference } from "../contracts/versioning";
import { ApprovalProxyClient } from "../services/approval-proxy";
import { ExpressService } from "../services/express";
import { errorMessage } from "../services/http";
import { DocumentReceipts, VersionGroups } from "../services/receipts";
import { VersioningClient } from "../services/versioning";
import { WorkfrontClient } from "../services/workfront";
import { canRecallTogether, planVersionUpdate, recallGroupApprovals, resumeVersionGroup, submitVersionGroup } from "../workflows/versioning";
import { documentAccessMessage, loadDocumentStatuses, loadSubmissionHistory } from "../workflows/submission-history";
import { clearDeletedDocument, collectDocumentLinks, confirmedDocumentDeletion,
    readDocumentDeletions, type DocumentDeletion, type DocumentLink } from "../workflows/document-links";
import type { SubmissionItem } from "../workflows/submit";
import SubmissionResults from "./SubmissionResults";
import type { PreparationPhase } from "./SubmissionChecklist";
import LoadingIndicator from "./LoadingIndicator";
import ReconnectPreviousSubmissions from "./ReconnectPreviousSubmissions";
import { recoveryBundles } from "../workflows/reconnect";
import { DocumentDeletionConsent, PreviousDocumentLinkConsent, DocumentLookupMessage, submissionLookupError, type DocumentLookupStatus } from "./DocumentDeletion";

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
            <strong>Workfront Version:</strong> {context.version.trim() || "Not reported"}<br />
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

export function DocumentCards({ groups, links, details, actions }: {
    groups: SubmissionGroup[]; links: DocumentLink[];
    details: (link: DocumentLink) => React.ReactNode;
    actions: (group: SubmissionGroup) => React.ReactNode;
}) {
    return <ul className="results">
        {groups.filter(group => links.some(link => link.groupIds[0] === group.id) ||
            (group.attempt && group.attempt.state !== "completed")).map(group =>
            <li className="result-card" key={group.id}>
                <strong>{group.projectName}</strong><p>{group.files.length} {group.files.length === 1 ? "file" : "files"} · {group.format.toUpperCase()}</p>
                <ul className="submission-status-list">{links.filter(link => link.groupIds[0] === group.id).map(link =>
                    <li key={link.key} className="submission-status-row">
                        {details(link)}
                        {!group.files.some(file => file.documentId === link.reference.documentId) &&
                            <p className="hint">Not included in the latest update.</p>}
                    </li>)}
                </ul>
                {actions(group)}
            </li>)}
        {links.filter(link => !link.groupIds.length).map(link =>
            <li className="result-card" key={link.key}>{details(link)}</li>)}
    </ul>;
}

export default function SubmissionVersions({ sdk, settings, revision, onOpen, onChanged, onHistoryLoaded, onBusyChange, externalBusy = false, uploadsAllowed = true }: {
    sdk: AddOnSDKAPI; settings: ConnectionSettings | null; revision: number;
    onOpen: (open: boolean) => void; onChanged: () => void;
    onHistoryLoaded?: (hasSubmissions: boolean) => void;
    onBusyChange?: (busy: boolean) => void;
    externalBusy?: boolean;
    uploadsAllowed?: boolean;
}) {
    const versions = useMemo(() => settings ? new VersioningClient(settings) : undefined, [settings]);
    const groups = useMemo(() => new VersionGroups(sdk), [sdk]);
    const receipts = useMemo(() => new DocumentReceipts(sdk), [sdk]);
    const express = useMemo(() => new ExpressService(sdk), [sdk]);
    const [saved, setSaved] = useState<SubmissionGroup[]>([]);
    const [groupReferences, setGroupReferences] = useState<GroupReference[]>([]);
    const [connectionReviewOpen, setConnectionReviewOpen] = useState(false);
    const [legacy, setLegacy] = useState<SubmissionReceipt[]>([]);
    const [contexts, setContexts] = useState<Record<string, VersionContext>>({});
    const [contextErrors, setContextErrors] = useState<Record<string, DocumentLookupStatus>>({});
    const [receiptStatuses, setReceiptStatuses] = useState<Record<string, string>>({});
    const [selected, setSelected] = useState<SubmissionGroup>();
    const [description, setDescription] = useState<Awaited<ReturnType<ExpressService["describe"]>>>();
    const [templates, setTemplates] = useState<TemplateSummary[]>([]);
    const [choices, setChoices] = useState<Record<string, string>>({});
    const [plan, setPlan] = useState<ReturnType<typeof planVersionUpdate>>();
    const [recall, setRecall] = useState<{ group: SubmissionGroup; contexts: VersionContext[] }>();
    const [links, setLinks] = useState<DocumentLink[]>([]);
    const [deletions, setDeletions] = useState<DocumentDeletion[]>([]);
    const [confirmingDeletion, setConfirmingDeletion] = useState<string>();
    const [forgetRequest, setForgetRequest] = useState<{
        link: DocumentLink; context: ReceiptContext; references: GroupReference[];
    }>();
    const [historyNotice, setHistoryNotice] = useState("");
    const [cleanupError, setCleanupError] = useState("");
    const [adopting, setAdopting] = useState(false);
    const [mappings, setMappings] = useState<Record<string, string>>({});
    const [error, setError] = useState("");
    const [notice, setNotice] = useState("");
    const [working, setBusy] = useState(false);
    const busy = working || externalBusy;
    const [historyLoading, setHistoryLoading] = useState(false);
    const [refresh, setRefresh] = useState(0);
    const [items, setItems] = useState<SubmissionItem[]>();
    const [preparation, setPreparation] = useState<PreparationPhase>();
    const generation = useRef(0);
    const lock = useRef(false);
    const historyContext = useRef<ReceiptContext>();
    useEffect(() => { setCleanupError(""); }, [settings]);
    useEffect(() => {
        onBusyChange?.(working);
        return () => onBusyChange?.(false);
    }, [working, onBusyChange]);
    useEffect(() => {
        const changed = () => {
            generation.current++;
            setSelected(undefined);
            setAdopting(false);
            setItems(undefined);
            setPreparation(undefined);
            setPlan(undefined);
            setRecall(undefined);
            setConfirmingDeletion(undefined);
            setForgetRequest(undefined);
            historyContext.current = undefined;
            setConnectionReviewOpen(false);
            setNotice("");
            setCleanupError("");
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
            setReceiptStatuses({});
            setSaved([]);
            setGroupReferences([]);
            setLegacy([]);
            setLinks([]);
            setDeletions([]);
            setHistoryNotice("");
            setConfirmingDeletion(undefined);
            setForgetRequest(undefined);
            historyContext.current = undefined;
            if (!settings || !versions) {
                setHistoryLoading(false);
                onHistoryLoaded?.(false);
                return;
            }
            setHistoryLoading(true);
            try {
                const { history, groups: loaded, references, failures, unavailableGroups } = await loadSubmissionHistory({
                    settings, receipts, groups, versions,
                    ensureCurrent: async sourceDocumentId => {
                        const actual = await sdk.app.document.id();
                        if (cancelled || current !== generation.current || actual !== sourceDocumentId) {
                            throw new Error("The Express document or selected submission changed.");
                        }
                    }
                });
                if (cancelled || current !== generation.current) return;
                historyContext.current = history.copied ? undefined : history.context;
                setGroupReferences(references);
                if (references.some(reference => reference.recoveryUnavailable === "metadata_quota")) {
                    failures.push("Some bundle recovery snapshots could not fit in Express metadata. Existing links still work, but those bundles cannot be restored after tenant deletion.");
                }
                if (cancelled || current !== generation.current) return;
                setSaved(loaded);
                if (failures.length) setError(failures.join(" "));
                const documentLinks = collectDocumentLinks(settings, history.collection?.receipts ?? [], loaded);
                setLinks(documentLinks);
                setHistoryNotice(history.copied ? "This file contains metadata from another Express document. It is not treated as this copy's submission history." :
                    unavailableGroups && !documentLinks.some(link => receiptMatchesConnection(link.reference, settings)) ? documentAccessMessage : "");
                const ungrouped = documentLinks.filter(link => !link.groupIds.length && receiptMatchesConnection(link.reference, settings))
                    .flatMap(link => link.receipts[0] ? [link.receipts[0]] : []);
                const readableDocuments = new Set<string>();
                onHistoryLoaded?.(documentLinks.length > 0 || references.length > 0 || unavailableGroups || loaded.some(group => group.attempt && group.attempt.state !== "completed"));
                const workfront = new WorkfrontClient(settings);
                try {
                    const evidence = await readDocumentDeletions(settings, documentLinks.flatMap(link => link.references), workfront);
                    if (!cancelled && current === generation.current) setDeletions(evidence);
                } catch (error) {
                    if (!cancelled && current === generation.current) setError(previous =>
                        `${previous} Deletion notifications could not be checked. Metadata was kept. ${errorMessage(error)}`.trim());
                }
                const documentIds = [...new Set(documentLinks.filter(link => receiptMatchesConnection(link.reference, settings))
                    .map(link => link.reference.documentId))];
                const isCurrent = () => !cancelled && current === generation.current;
                if (!isCurrent()) return;
                let concurrency = 1;
                if (settings.tenantConnection && documentIds.length > 1) {
                    try {
                        concurrency = (await workfront.getStatusConcurrency()).perUser;
                    } catch (error) {
                        if (isCurrent()) setContextErrors(Object.fromEntries(documentIds.map(id => [id, submissionLookupError(error)])));
                        return;
                    }
                }
                await loadDocumentStatuses({ documentIds, concurrency, isCurrent,
                    load: async documentId => {
                        if (settings.workfrontTokenType !== "Bearer") {
                            const link = documentLinks.find(item => item.reference.documentId === documentId &&
                                receiptMatchesConnection(item.reference, settings))!;
                            const approval = await new ApprovalProxyClient(settings).getApproval(link.reference.documentVersionId);
                            return approval.approvalExists
                                ? `Approval status: ${approval.status ?? "unavailable"}` : "No approval workflow found";
                        }
                        return versions.context(documentId);
                    },
                    onLoaded: (documentId, value) => {
                        if (typeof value === "string") {
                            setReceiptStatuses(previous => ({ ...previous, [documentId]: value }));
                            return;
                        }
                        readableDocuments.add(documentId);
                        setContexts(previous => ({ ...previous, [documentId]: value }));
                        setLegacy(ungrouped.filter(file => readableDocuments.has(file.documentId)));
                    },
                    onError: (documentId, error) => setContextErrors(previous => ({
                        ...previous, [documentId]: submissionLookupError(error)
                    }))
                });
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
        if (externalBusy || !versions || !settings || lock.current) return;
        setError("");
        setNotice("");
        setSelected(group);
        setItems(undefined);
        setPreparation(undefined);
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
        if (externalBusy || !versions || !recall || lock.current) return;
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
                ...Object.fromEntries(Object.entries(previous).filter(([id]) => !targets.has(id))),
                ...Object.fromEntries(Object.entries(result.errors).map(([id, text]) => [id, { text, error: true }]))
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

    async function forgetPreviousLink() {
        if (externalBusy || !settings || !forgetRequest || lock.current || historyLoading) return;
        lock.current = true;
        setBusy(true);
        setCleanupError("");
        const current = generation.current;
        try {
            await groups.forgetPreviousDocumentLink(forgetRequest.context, {
                workfrontHost: settings.workfrontHost, tenantConnection: settings.tenantConnection
            }, forgetRequest.link.references, forgetRequest.references);
            if (current !== generation.current) return;
            setForgetRequest(undefined);
            setNotice("The previous document link was forgotten. No Workfront content was changed.");
            onChanged();
        } catch (error) {
            if (current === generation.current) setCleanupError(`The previous document link could not be forgotten. ${errorMessage(error)}`);
        } finally {
            lock.current = false;
            setBusy(false);
            if (current === generation.current) setRefresh(value => value + 1);
        }
    }

    async function confirmDeletion(link: DocumentLink) {
        if (externalBusy || !settings || !versions || lock.current || confirmingDeletion !== link.key) return;
        lock.current = true;
        setBusy(true);
        setError("");
        setCleanupError("");
        const current = generation.current;
        try {
            await clearDeletedDocument({ settings, link, receipts, groups, versions, workfront: new WorkfrontClient(settings),
                ensureCurrent: async sourceDocumentId => {
                    if (current !== generation.current || await sdk.app.document.id() !== sourceDocumentId) {
                        throw new Error("The Express document or selected submission changed.");
                    }
                }
            });
            if (current !== generation.current) return;
            setConfirmingDeletion(undefined);
            setNotice("The deleted document's metadata was cleared from this Express file.");
            onChanged();
        } catch (error) {
            if (current === generation.current) setCleanupError(`Metadata cleanup was not completed. ${errorMessage(error)}`);
        } finally {
            lock.current = false; setBusy(false);
            if (current === generation.current) setRefresh(value => value + 1);
        }
    }

    async function submit() {
        if (externalBusy || !uploadsAllowed || !versions || !settings || !selected || !plan || !description || lock.current) return;
        lock.current = true;
        setBusy(true);
        setError("");
        const currentGeneration = ++generation.current;
        setItems(undefined);
        setPreparation("validating");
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
            const workfront = new WorkfrontClient(settings);
            const admission = settings.tenantConnection ? await workfront.getTenantSubmissionContext(true) : undefined;
            if (currentGeneration === generation.current) setPreparation("exporting");
            const files = await express.exportFiles(selected.format, selected.scope,
                selected.scope === "currentPage" && plan.included[0]?.pageId ? [plan.included[0].pageId] : undefined, admission?.upload);
            const latest = await express.describe("entireDocument");
            if (latest.pages.map(page => page.id).join("\0") !== description.pages.map(page => page.id).join("\0") ||
                selected.sourceDocumentId !== await sdk.app.document.id()) throw new Error("Express pages changed during export. Review the update again.");
            if (currentGeneration === generation.current) setPreparation("ready");
            const result = await submitVersionGroup({
                group: { ...selected, pageCount: description.documentPageCount }, plan, files, templates: selectedTemplates,
                versions, groups, workfrontHost: settings.workfrontHost, tenantConnection: settings.tenantConnection,
                workfront, approvals: approvalClient,
                uploadConcurrency: admission?.upload.concurrency?.perUser,
                onUpdate: value => { if (currentGeneration === generation.current) setItems(value); },
                onDocumentAttached: async item => {
                    if (!item.document) throw new Error("The Workfront version is missing.");
                    await receipts.record(receiptContext, {
                        submissionId: item.submissionId, documentId: item.document.ID,
                        documentVersionId: item.document.currentVersionID, workfrontHost: settings.workfrontHost,
                        fileName: item.fileName, submittedAt: new Date().toISOString(), format: selected.format, scope: selected.scope,
                        ...(settings.tenantConnection ? { tenantConnection: settings.tenantConnection } : {})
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
        if (externalBusy || !versions || !settings || !description || lock.current) return;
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
            await groups.remember(group, settings.workfrontHost, settings.tenantConnection);
            setAdopting(false);
            lock.current = false;
            await prepare(group);
        } catch (error) { setError(errorMessage(error)); } finally { lock.current = false; setBusy(false); }
    }
    async function recover(group: SubmissionGroup) {
        if (externalBusy || !versions || !settings || lock.current) return;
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
            const workfront = new WorkfrontClient(settings);
            const admission = settings.tenantConnection && current.attempt?.items.some(item => item.state === "pending" || item.state === "failed")
                ? await workfront.getTenantSubmissionContext(true) : undefined;
            const result = await resumeVersionGroup({
                group: current, versions, groups, workfrontHost: settings.workfrontHost, tenantConnection: settings.tenantConnection,
                templates: selectedTemplates, workfront, approvals,
                uploadConcurrency: admission?.upload.concurrency?.perUser,
                onUpdate: setItems,
                onDocumentAttached: async item => {
                    if (!item.document) throw new Error("The Workfront version is missing.");
                    await receipts.record(receiptContext, {
                        submissionId: item.submissionId, documentId: item.document.ID,
                        documentVersionId: item.document.currentVersionID, workfrontHost: settings.workfrontHost,
                        fileName: item.fileName, submittedAt: new Date().toISOString(), format: current.format, scope: current.scope,
                        ...(settings.tenantConnection ? { tenantConnection: settings.tenantConnection } : {})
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
                        entries.every(entry => entry.pageId) ? entries.map(entry => entry.pageId!) : undefined, admission?.upload);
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
        setPreparation(undefined);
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
    const previousBundles = settings ? recoveryBundles(settings, groupReferences, links.flatMap(link => link.receipts)) : [];
    if (!settings) return null;
    if (!saved.length && !links.length && !groupReferences.length && !selected && !adopting && !error && !historyNotice && !notice && !cleanupError) {
        return historyLoading ? <LoadingIndicator label="Loading saved submissions..." /> : null;
    }
    function documentDetails(link: DocumentLink) {
        const documentId = link.reference.documentId;
        const matches = receiptMatchesConnection(link.reference, settings!);
        const context = matches ? contexts[documentId] : undefined;
        const status = matches ? receiptStatuses[documentId] : undefined;
        const deletion = matches ? confirmedDocumentDeletion(link, deletions,
            Boolean(context || status) || !contextErrors[documentId]) : undefined;
        return <>
            {matches ? <a className="file-name" target="_blank" rel="noopener noreferrer"
                href={`https://${link.reference.workfrontHost}/document/${encodeURIComponent(documentId)}/overview`}>{context?.name || link.fileName}</a> :
                <strong className="file-name">{link.fileName}</strong>}
            {deletion ? null : !matches ? <p className="hint">Connect to the saved Workfront account to view this document.
                Its customer association has not been verified for this connection.</p> :
                context ? <VersionActions context={context} busy={busy} /> :
                    status ? <p role="status">{status}</p> :
                        contextErrors[documentId] ? <DocumentLookupMessage status={contextErrors[documentId]} /> :
                            <LoadingIndicator label="Checking status..." />}
            <DocumentDeletionConsent deletion={deletion} confirming={confirmingDeletion === link.key} busy={busy || historyLoading}
                onReview={() => setConfirmingDeletion(link.key)} onCancel={() => setConfirmingDeletion(undefined)}
                onConfirm={() => void confirmDeletion(link)} />
            {!matches && historyContext.current && <PreviousDocumentLinkConsent
                confirming={forgetRequest?.link.key === link.key} busy={busy || historyLoading}
                onReview={() => {
                    if (!historyContext.current || busy || historyLoading) return;
                    setForgetRequest({ link, context: historyContext.current,
                        references: groupReferences.filter(reference => receiptMatchesConnection(reference, link.reference)) });
                }}
                onCancel={() => setForgetRequest(undefined)} onConfirm={() => void forgetPreviousLink()} />}
        </>;
    }
    return <section className="form-section" aria-labelledby="version-updates-heading">
        <div className="section-heading"><h2 id="version-updates-heading">Documents</h2>
            {!selected && !adopting && !connectionReviewOpen && <Button size="s" variant="secondary" disabled={busy || historyLoading} onClick={() => setRefresh(value => value + 1)}>Refresh status</Button>}
        </div>
        {error && !preparation && <p role="alert" className="error">{error}</p>}
        {cleanupError && <p role="alert" className="error">{cleanupError}</p>}
        {historyNotice && <p className="hint">{historyNotice}</p>}
        {notice && <p role="status">{notice}</p>}
        {SERVICE_MODE === "multiTenant" && !selected && !adopting && !recall && previousBundles.length > 0 && <ReconnectPreviousSubmissions sdk={sdk} settings={settings}
            key={`${settings.tenantConnection?.connectionId}:${settings.workfrontHost}`} bundles={previousBundles}
            externalBusy={externalBusy || (busy && !connectionReviewOpen)} onOpen={open => {
                setConnectionReviewOpen(open); onOpen(open);
            }} onBusyChange={setBusy}
            onDone={reconnected => {
                if (reconnected) setNotice("The entire bundle was reconnected. No Workfront files or approvals were created.");
                setRefresh(value => value + 1);
                if (reconnected) onChanged();
            }} />}
        {busy && !selected && !adopting && !recall && !connectionReviewOpen && <LoadingIndicator label="Resuming saved submission..." />}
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
            <h3>{items || preparation ? "Version update results" : "Review version update"}</h3>
            <p>{selected.projectName} · {selected.format.toUpperCase()}</p>
            {items || preparation ? <SubmissionResults items={items ?? []} busy={busy} workfrontHost={settings.workfrontHost}
                preparation={preparation} preparationError={error}
                projectName={selected.projectName} onBackToHome={close} /> : <>
                <MultiPageNotice multiPage={selected.pageCount > 1 || (description?.documentPageCount ?? 0) > 1}
                    aggregate={!isPageExport(selected.format)} />
                {selected.attempt && selected.attempt.state !== "completed" && <p role="alert" className="error">
                    This group has an unfinished update. Return to history and check its saved progress before another upload.</p>}
                <p className="hint">The project, export format and page scope stay fixed. Use New submission to choose a different destination or export layout.</p>
                <div className="result-card">
                {busy && !recall && !plan && <LoadingIndicator label="Loading file details and approval templates..." />}
                <ul className="submission-status-list">{plan?.included.map((entry, index) => {
                    const context = entry.previous ? contexts[entry.previous.documentId] : undefined;
                    const lookupError = entry.previous ? contextErrors[entry.previous.documentId] : undefined;
                    return <li className="submission-status-row" key={entry.artifactId}>
                        <strong>{entry.previous?.fileName ?? `New file ${index + 1}`}</strong>
                        <p>{entry.previous ? "Add a new version" : "Create a new document"}</p>
                        {context && <VersionActions context={context} busy={busy} />}
                        {lookupError && <DocumentLookupMessage status={lookupError} />}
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
                    <Button variant="accent" disabled={busy || !uploadsAllowed || !plan || !plan.included.length || blocked ||
                        plan.included.some(entry => !choices[entry.artifactId]) || Boolean(selected.attempt && selected.attempt.state !== "completed")}
                        onClick={() => void submit()}>{busy ? "Preparing update..." : "Submit updated files for approval"}</Button>
                    <Button variant="secondary" disabled={busy} onClick={close}>Back to home</Button>
                </div>
            </>}
        </> : <>
            {!connectionReviewOpen && <DocumentCards groups={saved} links={links} details={documentDetails} actions={group =>
                group.files.some(file => contextErrors[file.documentId] && !contextErrors[file.documentId]?.error) ? null : <>
                <GroupRecallActions group={group} contexts={group.files.map(file => contexts[file.documentId])} busy={busy}
                    onRecall={() => setRecall({ group, contexts: group.files.flatMap(file =>
                        contexts[file.documentId] ? [contexts[file.documentId]!] : []) })} />
                <div className="receipt-actions">
                {group.attempt && group.attempt.state !== "completed" ? <>
                    <p role="alert" className="hint">This update is incomplete. Do not upload another copy.</p>
                    <p className="hint">Resume checks existing uploads, continues their approvals, and exports only unfinished files using the current Express content. Confirmed uploads will not be repeated.</p>
                    <Button size="s" variant="secondary" disabled={busy} onClick={() => void recover(group)}>Resume unfinished update</Button>
                </> : <Button size="s" variant="secondary" disabled={busy || !uploadsAllowed || historyLoading ||
                    links.some(link => link.groupIds.includes(group.id) && confirmedDocumentDeletion(link, deletions,
                        Boolean(contexts[link.reference.documentId]) || !contextErrors[link.reference.documentId]))} onClick={() => void prepare(group)}>
                    Submit new version
                </Button>}
                </div>
            </>} />}
            {!connectionReviewOpen && legacy.length > 0 && settings.workfrontTokenType === "Bearer" &&
                <Button size="s" variant="secondary" disabled={busy || historyLoading} onClick={() => void startAdoption()}>Set up version updates for existing submissions</Button>}
        </>}
    </section>;
}
