import "@spectrum-web-components/theme/express/scale-medium.js";
import "@spectrum-web-components/theme/express/theme-light.js";
import "@spectrum-web-components/theme/express/theme-dark.js";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import { Theme } from "@swc-react/theme";
import React, { useEffect, useMemo, useRef, useState } from "react";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { AppEvent } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import type { ConnectionSettings as Settings } from "../config";
import type { ApprovalTemplate, TemplateSummary } from "../contracts/approvals";
import { ApprovalProxyClient } from "../services/approval-proxy";
import { ExpressService, type ExportFormat, type ExportScope } from "../services/express";
import { errorMessage } from "../services/http";
import { WorkfrontClient, type Project } from "../services/workfront";
import { DocumentReceipts, VersionGroups } from "../services/receipts";
import { buildApprovalPaths } from "../workflows/approval-paths";
import { continueApproval, submitFiles, type SubmissionItem } from "../workflows/submit";
import ConnectionSettings from "./ConnectionSettings";
import ProjectSearch from "./ProjectSearch";
import SubmissionResults from "./SubmissionResults";
import DocumentSubmissions from "./DocumentSubmissions";
import type { PreparationPhase } from "./SubmissionChecklist";
import { disconnectRememberedSession, ensureSessionAccess, restoreRememberedSession } from "../services/session";
import SubmissionVersions from "./SubmissionVersions";
import { isPageExport, type SubmissionGroup } from "../contracts/versioning";
import { VersioningClient } from "../services/versioning";
import { planVersionUpdate, submitVersionGroup } from "../workflows/versioning";
import "./App.css";
import LoadingIndicator from "./LoadingIndicator";

function ApprovalForm({ settings, sdk, onDisconnect, onReceiptSaved, disconnecting, onSubmittingChange, hasSubmissions }: {
    settings: Settings;
    sdk: AddOnSDKAPI;
    onDisconnect: () => void;
    onReceiptSaved: () => void;
    disconnecting: boolean;
    onSubmittingChange: (submitting: boolean) => void;
    hasSubmissions: boolean;
}) {
    const workfront = useMemo(() => new WorkfrontClient(settings), [settings]);
    const approvals = useMemo(() => new ApprovalProxyClient(settings), [settings]);
    const express = useMemo(() => new ExpressService(sdk), [sdk]);
    const [project, setProject] = useState<Project | null>(null);
    const [templates, setTemplates] = useState<TemplateSummary[]>([]);
    const [templateId, setTemplateId] = useState("");
    const [templatesLoading, setTemplatesLoading] = useState(false);
    const [templateError, setTemplateError] = useState("");
    const [scope, setScope] = useState<ExportScope>("currentPage");
    const [format, setFormat] = useState<ExportFormat>("png");
    const [description, setDescription] = useState<Awaited<ReturnType<ExpressService["describe"]>>>();
    const [descriptionError, setDescriptionError] = useState("");
    const [refresh, setRefresh] = useState(0);
    const [busy, setBusy] = useState(false);
    const submissionLock = useRef(false);
    const [preparation, setPreparation] = useState<PreparationPhase>();
    const [submittedTemplate, setSubmittedTemplate] = useState<ApprovalTemplate>();
    const [error, setError] = useState("");
    const [items, setItems] = useState<SubmissionItem[]>([]);
    const [sessionExpired, setSessionExpired] = useState(false);
    const [sessionError, setSessionError] = useState("");
    const [newSubmissionOpen, setNewSubmissionOpen] = useState(false);

    useEffect(() => {
        if (!hasSubmissions) setNewSubmissionOpen(false);
    }, [hasSubmissions]);

    useEffect(() => {
        const expiresAt = settings.oauthExpiresAt;
        if (expiresAt === undefined) return;
        let timer: ReturnType<typeof setTimeout>;
        let cancelled = false;
        const checkExpiry = async () => {
            try {
                const current = settings.oauthSessionId ? await ensureSessionAccess(settings) : settings;
                if (cancelled) return;
                const remaining = (current.oauthExpiresAt ?? expiresAt) - Date.now();
                const sessionRemaining = current.oauthSessionExpiresAt === undefined ?
                    Number.POSITIVE_INFINITY : current.oauthSessionExpiresAt - Date.now();
                if (remaining <= 0 || sessionRemaining <= 0) setSessionExpired(true);
                else timer = setTimeout(checkExpiry, Math.min(Math.max(1000,
                    Math.min(remaining - (settings.oauthSessionId ? 60_000 : 0), sessionRemaining)), 2_147_483_647));
            } catch (error) {
                if (!cancelled) {
                    setSessionExpired(true);
                    setSessionError(errorMessage(error));
                }
            }
        };
        checkExpiry();
        return () => { cancelled = true; clearTimeout(timer); };
    }, [settings]);

    useEffect(() => {
        let cancelled = false;
        setDescription(undefined);
        setDescriptionError("");
        express.describe(scope).then(value => {
            if (cancelled) return;
            setDescription(value);
            setScope(value.scope);
            setFormat(previous => value.hasMotion ? "mp4" : value.formats.includes(previous) ? previous : "png");
        }).catch(error => {
            if (!cancelled) setDescriptionError(errorMessage(error));
        });
        return () => { cancelled = true; };
    }, [express, scope, refresh]);

    useEffect(() => {
        let cancelled = false;
        setTemplates([]);
        setTemplateId("");
        setTemplateError("");
        setTemplatesLoading(Boolean(project));
        if (project) {
            approvals.listTemplates().then(values => {
                if (!cancelled) {
                    setTemplates(values);
                    setTemplatesLoading(false);
                }
            }).catch(error => {
                if (!cancelled) {
                    setTemplateError(errorMessage(error));
                    setTemplatesLoading(false);
                }
            });
        }
        return () => { cancelled = true; };
    }, [approvals, project, refresh]);

    async function submit() {
        if (submissionLock.current || busy || disconnecting || sessionExpired || !project || !templateId || items.length || !description) return;
        submissionLock.current = true;
        setBusy(true);
        setError("");
        setPreparation("validating");
        onSubmittingChange(true);
        try {
            const receiptService = new DocumentReceipts(sdk);
            const { context: receiptContext } = await receiptService.load();
            const template = await approvals.getTemplate(templateId);
            setSubmittedTemplate(template);
            const batchId = crypto.randomUUID();
            buildApprovalPaths(template, batchId);
            setPreparation("exporting");
            const exportDescription = await express.describe(scope);
            const files = await express.exportFiles(format, scope,
                scope === "currentPage" ? exportDescription.pages.map(page => page.id) : undefined);
            const afterExport = await express.describe(scope);
            if (receiptContext.expressDocumentId !== await sdk.app.document.id() ||
                exportDescription.pages.map(page => page.id).join("\0") !== afterExport.pages.map(page => page.id).join("\0")) {
                throw new Error("The Express document or selected pages changed during export. Review the submission again.");
            }
            setPreparation("ready");
            const recordAttached = async (item: SubmissionItem) => {
                if (!item.document) throw new Error("The uploaded document reference is missing.");
                await receiptService.record(receiptContext, {
                    submissionId: item.submissionId, documentId: item.document.ID,
                    documentVersionId: item.document.currentVersionID, workfrontHost: settings.workfrontHost,
                    fileName: item.fileName.slice(0, 256), submittedAt: new Date().toISOString(), format, scope
                });
                onReceiptSaved();
            };
            if (settings.workfrontTokenType !== "Bearer") {
                await submitFiles({ files, projectId: project.ID, template, workfront, approvals,
                    onUpdate: setItems, onDocumentAttached: recordAttached });
                return;
            }
            const group: SubmissionGroup = {
                id: crypto.randomUUID(), sourceDocumentId: receiptContext.expressDocumentId,
                projectId: project.ID, projectName: project.name, format, scope,
                pageCount: exportDescription.documentPageCount, revision: 0, files: []
            };
            const sourceIds = isPageExport(format) ? files.map(file => {
                if (!file.pageId) throw new Error("Express did not return a source page identifier. Refresh and export again.");
                return file.pageId;
            }) : exportDescription.pages.map(page => page.id);
            const plan = planVersionUpdate(group, sourceIds);
            await submitVersionGroup({
                group, plan, files, templates: Object.fromEntries(plan.included.map(entry => [entry.artifactId, template])),
                versions: new VersioningClient(settings), groups: new VersionGroups(sdk),
                workfrontHost: settings.workfrontHost, workfront, approvals, onUpdate: setItems,
                onDocumentAttached: recordAttached
            });
            onReceiptSaved();
        } catch (error) {
            setError(errorMessage(error));
        } finally {
            submissionLock.current = false;
            setBusy(false);
            onSubmittingChange(false);
        }
    }

    async function resumeApproval(itemsToResume: SubmissionItem[]) {
        if (submissionLock.current || busy || disconnecting || sessionExpired || !submittedTemplate) return;
        submissionLock.current = true;
        setBusy(true);
        setError("");
        onSubmittingChange(true);
        try {
            for (const item of itemsToResume) {
                const updated = await continueApproval({
                    item, template: submittedTemplate, approvals,
                    onUpdate: updated => setItems(previous => previous.map(value =>
                        value.submissionId === updated.submissionId ? updated : value))
                });
                if (updated.phase !== "submitted") break;
            }
            onReceiptSaved();
        } catch (error) {
            setError(errorMessage(error));
        } finally {
            submissionLock.current = false;
            setBusy(false);
            onSubmittingChange(false);
        }
    }

    return <>
        <div className="connection-bar">
            <div><span className="eyebrow">{settings.oauthExpiresAt === undefined ? "Developer connection" :
                sessionExpired ? "Session expired" : "Connected to Workfront"}</span>
                <span className="connection-host" title={settings.workfrontHost}>{settings.workfrontHost}</span></div>
            <Button size="s" variant="secondary" disabled={busy || disconnecting} onClick={onDisconnect}>
                {disconnecting && <ProgressCircle slot="icon" size="s" indeterminate label="Disconnecting" />}
                {disconnecting ? "Disconnecting..." : "Disconnect"}
            </Button>
        </div>
        {sessionExpired && <p role="alert" className="error">{sessionError || "Your Adobe session has expired."} Save any submission details,
            then disconnect and sign in again. No submission will be retried automatically.</p>}
        {preparation ? <SubmissionResults items={items} busy={busy} workfrontHost={settings.workfrontHost}
            preparation={preparation} preparationError={error}
            onContinueApproval={sessionExpired || settings.workfrontTokenType === "Bearer" ? undefined : resumeApproval}
            projectName={project?.name ?? ""} onNewSubmission={() => {
                setItems([]);
                setError("");
                setPreparation(undefined);
                setSubmittedTemplate(undefined);
                setNewSubmissionOpen(true);
                setRefresh(previous => previous + 1);
            }} /> : <details className="new-submission-form" open={!hasSubmissions || newSubmissionOpen}
                onToggle={event => {
                    if (hasSubmissions) setNewSubmissionOpen(event.currentTarget.open);
                }}>
        <summary hidden={!hasSubmissions}>Create a new submission</summary>
        <section className="form-section" aria-labelledby="destination-heading">
        <h2 id="destination-heading"><span className="step-number">1</span> Destination</h2>
        <ProjectSearch client={workfront} value={project} disabled={busy || items.length > 0} onChange={setProject} />
        </section>
        <section className="form-section" aria-labelledby="workflow-heading">
        <h2 id="workflow-heading"><span className="step-number">2</span> Approval workflow</h2>
        <label htmlFor="approval-template">Approval template</label>
        <select id="approval-template" disabled={!project || templatesLoading || busy || items.length > 0}
            value={templateId} onChange={event => setTemplateId(event.target.value)}>
            <option value="">{templatesLoading ? "Loading templates..." : "Select an approval template"}</option>
            {templates.map(template => <option key={template.templateId} value={template.templateId}>{template.name}</option>)}
        </select>
        {templatesLoading && <LoadingIndicator label="Loading approval templates..." />}
        <p className="hint">Choose a review workflow available to your Workfront account.</p>
        {project && !templatesLoading && !templateError && !templates.length &&
            <p role="status">No approval templates are available to this user.</p>}
        {templateError && <p role="alert" className="error">{templateError}</p>}
        </section>
        <section className="form-section" aria-labelledby="export-heading">
        <div className="section-heading">
            <h2 id="export-heading"><span className="step-number">3</span> Export settings</h2>
            <Button size="s" variant="secondary" disabled={busy} onClick={() => setRefresh(previous => previous + 1)}>Refresh</Button>
        </div>
        {!description && !descriptionError && <LoadingIndicator label="Reading Express document..." />}
        {description && <div className="document-preview">
            <strong>{description.title || "Untitled document"}</strong>
            <span className="hint">{description.pageCount} {description.pageCount === 1 ? "page" : "pages"} in selected range</span>
        </div>}
        <label htmlFor="export-scope">Pages to export</label>
        <select id="export-scope" disabled={!description || description.hasMotion || busy || items.length > 0} value={scope}
            onChange={event => setScope(event.target.value === "entireDocument" ? "entireDocument" : "currentPage")}>
            <option value="currentPage">Current page</option>
            <option value="entireDocument">Entire document</option>
        </select>
        <label htmlFor="export-format">Export format</label>
        <select id="export-format" disabled={!description || description.hasMotion || busy || items.length > 0} value={format}
            onChange={event => {
                const chosen = description?.formats.find(value => value === event.target.value);
                if (chosen) setFormat(chosen);
            }}>
            {!description && <option value="png">Reading document...</option>}
            {description?.formats.map(value => <option key={value} value={value}>{value.toUpperCase()}</option>)}
        </select>
        {scope === "entireDocument" && (format === "png" || format === "jpg") &&
            <p className="hint">Each page becomes a separate file and approval.</p>}
        {description?.hasMotion && <p className="hint">Videos are exported as the entire document in MP4 format.</p>}
        {descriptionError && <p role="alert" className="error">{descriptionError}</p>}
        <p className="hint">Refresh after editing your Express document.</p>
        </section>
        <div className="submit-area">
            <Button variant="accent" disabled={busy || disconnecting || sessionExpired || !project || !templateId || !description || items.length > 0}
                onClick={submit}>{busy ? "Preparing submission..." : "Submit for approval"}</Button>
            <p className="hint">A new file and approval will be created in Workfront.</p>
        </div>
        </details>}
    </>;
}

export default function App({ addOnUISdk }: { addOnUISdk: AddOnSDKAPI }) {
    const [settings, setSettings] = useState<Settings | null>(null);
    const [receiptRevision, setReceiptRevision] = useState(0);
    const [submitting, setSubmitting] = useState(false);
    const [versionOpen, setVersionOpen] = useState(false);
    const [hasSubmissions, setHasSubmissions] = useState(false);
    const [restoring, setRestoring] = useState(true);
    const [connectionError, setConnectionError] = useState("");
    const [disconnecting, setDisconnecting] = useState(false);
    const [developerMode, setDeveloperMode] = useState(false);
    const developerClicks = useRef({ count: 0, started: 0 });
    const [theme, setTheme] = useState<"light" | "dark">(addOnUISdk.app.ui.theme === "dark" ? "dark" : "light");
    function handleDeveloperClick() {
        const clicks = developerClicks.current;
        const now = Date.now();
        if (!clicks.count || now - clicks.started > 2000) {
            clicks.count = 0;
            clicks.started = now;
        }
        clicks.count++;
        if (clicks.count === 5) {
            clicks.count = 0;
            setDeveloperMode(value => !value);
        }
    }
    useEffect(() => {
        let cancelled = false;
        restoreRememberedSession(addOnUISdk.instance.clientStorage).then(value => {
            if (!cancelled) setSettings(value);
        }).catch(error => { if (!cancelled) setConnectionError(errorMessage(error)); })
            .finally(() => { if (!cancelled) setRestoring(false); });
        return () => { cancelled = true; };
    }, [addOnUISdk]);
    async function disconnect() {
        if (disconnecting) return;
        setDisconnecting(true);
        setConnectionError("");
        try {
            await disconnectRememberedSession(addOnUISdk.instance.clientStorage, settings ?? undefined);
            setSettings(null);
            setSubmitting(false);
        } catch (error) {
            setConnectionError(`Disconnect could not be confirmed: ${errorMessage(error)}`);
        } finally { setDisconnecting(false); }
    }
    useEffect(() => {
        const changeTheme = (event: { theme: string }) => setTheme(event.theme === "dark" ? "dark" : "light");
        addOnUISdk.app.on(AppEvent.themechange, changeTheme);
        return () => addOnUISdk.app.off(AppEvent.themechange, changeTheme);
    }, [addOnUISdk]);
    return <Theme system="express" scale="medium" color={theme}>
        <main className="container" data-theme={theme}>
            <header className="panel-header">
                <button type="button" className="eyebrow developer-mode-trigger" onClick={handleDeveloperClick}>Workfront approvals</button>
                <h1>{settings ? "Submit for approval" : "Connect to Workfront"}</h1>
                <p className="hint">Send your Express content for review with Workfront and Frame.io.</p>
            </header>
            {developerMode && <div className="connection-bar">
                <span role="status">Developer mode enabled</span>
                <Button size="s" variant="secondary" onClick={() => {
                    developerClicks.current.count = 0;
                    setDeveloperMode(false);
                }}>Hide developer tools</Button>
            </div>}
            {connectionError && <p role="alert" className="error">{connectionError}</p>}
            {!settings && connectionError && <Button variant="secondary" disabled={disconnecting} onClick={disconnect}>
                {disconnecting && <ProgressCircle slot="icon" size="s" indeterminate label="Disconnecting" />}
                {disconnecting ? "Disconnecting..." : "Forget saved connection"}
            </Button>}
            {!submitting && <SubmissionVersions sdk={addOnUISdk} settings={settings} revision={receiptRevision}
                onOpen={setVersionOpen} onHistoryLoaded={setHasSubmissions}
                onChanged={() => setReceiptRevision(value => value + 1)} />}
            {developerMode && !submitting && !versionOpen && settings &&
                <DocumentSubmissions sdk={addOnUISdk} settings={settings} revision={receiptRevision}
                    onRefresh={() => setReceiptRevision(value => value + 1)} />}
            {versionOpen ? null : restoring ? <LoadingIndicator label="Restoring your Workfront connection..." /> : settings ? <ApprovalForm settings={settings} sdk={addOnUISdk}
                    onDisconnect={disconnect} disconnecting={disconnecting}
                        hasSubmissions={hasSubmissions} onSubmittingChange={setSubmitting}
                        onReceiptSaved={() => setReceiptRevision(value => value + 1)} /> :
                <ConnectionSettings sdk={addOnUISdk} developerMode={developerMode}
                    onConnect={value => { setConnectionError(""); setSettings(value); }} />}
        </main>
    </Theme>;
}
