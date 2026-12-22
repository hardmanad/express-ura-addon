import "@spectrum-web-components/theme/express/scale-medium.js";
import "@spectrum-web-components/theme/express/theme-light.js";
import "@spectrum-web-components/theme/express/theme-dark.js";
import { Button } from "@swc-react/button";
import { ProgressCircle } from "@swc-react/progress-circle";
import { Theme } from "@swc-react/theme";
import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { AppEvent } from "https://express.adobe.com/static/add-on-sdk/sdk.js";
import { SERVICE_MODE, type ConnectionSettings as Settings } from "../config";
import type { ApprovalTemplate, TemplateSummary } from "../contracts/approvals";
import { ApprovalProxyClient } from "../services/approval-proxy";
import { ExpressService, EXPORT_CONTENT_TYPES, type ExportFormat, type ExportScope } from "../services/express";
import { errorMessage } from "../services/http";
import { WorkfrontClient, type Project } from "../services/workfront";
import { DocumentReceipts, VersionGroups } from "../services/receipts";
import { buildApprovalPaths } from "../workflows/approval-paths";
import { continueApproval, submitFiles, type SubmissionItem } from "../workflows/submit";
import ConnectionSettings, { ConnectedWorkfront } from "./ConnectionSettings";
import ProjectSearch from "./ProjectSearch";
import SubmissionResults from "./SubmissionResults";
import type { PreparationPhase } from "./SubmissionChecklist";
import { disconnectRememberedSession, disconnectRememberedTenantSession, ensureSessionAccess,
    restoreRememberedFixedSession, disconnectRememberedFixedSession, startRememberedFixedSession,
    rememberedTenantHost, restoreRememberedTenantSession, startRememberedTenantSession } from "../services/session";
import SubmissionVersions from "./SubmissionVersions";
import { isPageExport, type SubmissionGroup } from "../contracts/versioning";
import { VersioningClient } from "../services/versioning";
import { planVersionUpdate, submitVersionGroup } from "../workflows/versioning";
import "./App.css";
import LoadingIndicator from "./LoadingIndicator";
import SubscriptionHealth from "./SubscriptionHealth";
import type { TenantSubscriptionStatus } from "../contracts/tenancy";
import OrganizationDisabled from "./OrganizationDisabled";
import { isOrganizationDisabled, isTenantNotConfigured, onOrganizationDisabled, reportDisabledOrganization } from "../services/tenant-access";
import { forgetTenantBrowserReference } from "../services/session";
import { startTiming, time } from "../services/timing";
import FixedInstallationManagement from "./FixedInstallationManagement";

function ApprovalForm({ settings, sdk, onReconnect, onSessionExpiredChange, onReceiptSaved, disconnecting, onSubmittingChange, hasSubmissions, uploadsAllowed, healthRevision, interactionDisabled }: {
    settings: Settings;
    sdk: AddOnSDKAPI;
    onReconnect: (settings: Settings) => void;
    onSessionExpiredChange: (expired: boolean) => void;
    onReceiptSaved: () => void;
    disconnecting: boolean;
    onSubmittingChange: (submitting: boolean) => void;
    hasSubmissions: boolean;
    uploadsAllowed: boolean;
    healthRevision: number;
    interactionDisabled: boolean;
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
    const [tenantContext, setTenantContext] = useState<Awaited<ReturnType<WorkfrontClient["getTenantSubmissionContext"]>>>();
    const [tenantError, setTenantError] = useState("");
    const formats = description?.formats.filter(value => !settings.tenantConnection ||
        tenantContext?.upload.contentTypes.includes(EXPORT_CONTENT_TYPES[value]!)) ?? [];

    useEffect(() => { onSessionExpiredChange(sessionExpired); }, [sessionExpired, onSessionExpiredChange]);

    async function signInAgain() {
        if (submissionLock.current || busy || disconnecting || interactionDisabled || !settings.tenantConnection) return;
        submissionLock.current = true;
        setBusy(true);
        onSubmittingChange(true);
        try {
            const renewed = settings.serviceMode === "singleTenant"
                ? await startRememberedFixedSession(sdk.app.oauth, sdk.instance.clientStorage)
                : await startRememberedTenantSession(sdk.app.oauth, sdk.instance.clientStorage, settings.workfrontHost);
            onReconnect(renewed);
            setSessionExpired(false);
            setSessionError("");
        } catch (error) {
            reportDisabledOrganization(error, settings);
            setSessionError(errorMessage(error));
        } finally {
            submissionLock.current = false;
            setBusy(false);
            onSubmittingChange(false);
        }
    }

    useEffect(() => {
        if (!settings.tenantConnection) return;
        let cancelled = false;
        setTenantContext(undefined);
        setTenantError("");
        workfront.getTenantSubmissionContext().then(value => {
            if (!cancelled) setTenantContext(value);
        }).catch(error => { if (!cancelled) setTenantError(errorMessage(error)); });
        return () => { cancelled = true; };
    }, [settings, workfront, refresh, healthRevision]);

    useEffect(() => {
        if (!settings.tenantConnection || !tenantContext || !description) return;
        const available = description.formats.filter(value => tenantContext.upload.contentTypes.includes(EXPORT_CONTENT_TYPES[value]!));
        setFormat(previous => available.includes(previous) ? previous : available[0] ?? previous);
    }, [settings, tenantContext, description]);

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
        if (submissionLock.current || busy || disconnecting || interactionDisabled || sessionExpired || !uploadsAllowed || !project || !templateId || items.length || !description) return;
        submissionLock.current = true;
        setBusy(true);
        setError("");
        setPreparation("validating");
        onSubmittingChange(true);
        const groupId = crypto.randomUUID();
        const timing = { groupId, format, scope };
        const finishSubmission = startTiming("submission.total", timing);
        let submissionError: unknown;
        let submissionFailed = false;
        let submissionIncomplete = false;
        try {
            const admission = settings.tenantConnection
                ? await time("submission.readiness", () => workfront.getTenantSubmissionContext(true), timing) : undefined;
            const receiptService = new DocumentReceipts(sdk);
            const { context: receiptContext } = await time("submission.load-receipts", () => receiptService.load(), timing);
            const template = await time("submission.load-template", () => approvals.getTemplate(templateId), timing);
            setSubmittedTemplate(template);
            const batchId = crypto.randomUUID();
            await time("submission.validate-template", () => buildApprovalPaths(template, batchId), timing);
            setPreparation("exporting");
            const exportDescription = await express.describe(scope);
            const files = await time("submission.export", () => express.exportFiles(format, scope,
                scope === "currentPage" ? exportDescription.pages.map(page => page.id) : undefined, admission?.upload), timing);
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
                    fileName: item.fileName.slice(0, 256), submittedAt: new Date().toISOString(), format, scope,
                    ...(settings.tenantConnection ? { tenantConnection: settings.tenantConnection } : {})
                });
                onReceiptSaved();
            };
            if (settings.workfrontTokenType !== "Bearer") {
                const submitted = await submitFiles({ files, projectId: project.ID, template, workfront, approvals,
                    onUpdate: setItems, onDocumentAttached: recordAttached });
                submissionIncomplete = submitted.some(item => item.phase !== "submitted");
                return;
            }
            const group: SubmissionGroup = {
                id: groupId, sourceDocumentId: receiptContext.expressDocumentId,
                projectId: project.ID, projectName: project.name, format, scope,
                pageCount: exportDescription.documentPageCount, revision: 0, files: []
            };
            const sourceIds = isPageExport(format) ? files.map(file => {
                if (!file.pageId) throw new Error("Express did not return a source page identifier. Refresh and export again.");
                return file.pageId;
            }) : exportDescription.pages.map(page => page.id);
            const plan = planVersionUpdate(group, sourceIds);
            const submitted = await submitVersionGroup({
                group, plan, files, templates: Object.fromEntries(plan.included.map(entry => [entry.artifactId, template])),
                versions: new VersioningClient(settings), groups: new VersionGroups(sdk),
                workfrontHost: settings.workfrontHost, tenantConnection: settings.tenantConnection,
                workfront, approvals, uploadConcurrency: admission?.upload.concurrency?.perUser, onUpdate: setItems,
                onDocumentAttached: recordAttached
            });
            submissionIncomplete = submitted.attempt?.state !== "completed";
            onReceiptSaved();
        } catch (error) {
            submissionFailed = true;
            submissionError = error;
            setError(errorMessage(error));
        } finally {
            finishSubmission(submissionFailed ? "error" : submissionIncomplete ? "incomplete" : "success", submissionError);
            submissionLock.current = false;
            setBusy(false);
            onSubmittingChange(false);
        }
    }

    async function resumeApproval(itemsToResume: SubmissionItem[]) {
        if (submissionLock.current || busy || disconnecting || interactionDisabled || sessionExpired || !submittedTemplate) return;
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
        {sessionExpired && <div>
            <p role="alert" className="error">{sessionError || "It's time to sign in again. Your Workfront session has expired."}
                {!settings.tenantConnection && " Save any submission details, then disconnect and sign in again."}
                {" "}No submission will be retried automatically.</p>
            {settings.tenantConnection && <Button variant="accent" disabled={busy || disconnecting || interactionDisabled}
                onClick={signInAgain}>Sign in again</Button>}
        </div>}
        {preparation ? <SubmissionResults items={items} busy={busy} workfrontHost={settings.workfrontHost}
            preparation={preparation} preparationError={error}
            onContinueApproval={sessionExpired || (settings.workfrontTokenType === "Bearer" && !settings.tenantConnection) ? undefined : resumeApproval}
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
            {formats.map(value => <option key={value} value={value}>{value.toUpperCase()}</option>)}
        </select>
        {scope === "entireDocument" && (format === "png" || format === "jpg") &&
            <p className="hint">Each page becomes a separate file and approval.</p>}
        {description?.hasMotion && <p className="hint">Videos are exported as the entire document in MP4 format.</p>}
        {descriptionError && <p role="alert" className="error">{descriptionError}</p>}
        {tenantError && <p role="alert" className="error">{tenantError}</p>}
        {settings.tenantConnection && description && tenantContext && !formats.length &&
            <p role="alert" className="error">No export format is supported by both this document and the upload service.</p>}
        <p className="hint">Refresh after editing your Express document.</p>
        </section>
        <div className="submit-area">
            <Button variant="accent" disabled={busy || disconnecting || interactionDisabled || sessionExpired || !uploadsAllowed || !project || !templateId || !description || items.length > 0 ||
                Boolean(settings.tenantConnection && (!tenantContext || !formats.includes(format)))}
                onClick={submit}>{busy ? "Preparing submission..." : "Submit for approval"}</Button>
            <p className="hint">A new file and approval will be created in Workfront.</p>
        </div>
        </details>}
    </>;
}

export default function App({ addOnUISdk }: { addOnUISdk: AddOnSDKAPI }) {
    const [settings, setSettings] = useState<Settings | null>(null);
    const settingsRef = useRef(settings);
    settingsRef.current = settings;
    const [disabledHost, setDisabledHost] = useState<string>();
    const disabledHostRef = useRef<string>();
    const [connectionExpired, setConnectionExpired] = useState(false);
    const [receiptRevision, setReceiptRevision] = useState(0);
    const [submitting, setSubmitting] = useState(false);
    const [versionBusy, setVersionBusy] = useState(false);
    const [healthBusy, setHealthBusy] = useState(false);
    const [cleanupBusy, setCleanupBusy] = useState(false);
    const [fixedActivityBlocked, setFixedActivityBlocked] = useState(false);
    const fixedActivityBlockedRef = useRef(false);
    const [uploadsAllowed, setUploadsAllowed] = useState(true);
    const [healthRevision, setHealthRevision] = useState(0);
    const refreshHealthAdmission = useCallback(() => setHealthRevision(value => value + 1), []);
    const [versionOpen, setVersionOpen] = useState(false);
    const [configurationProblem, setConfigurationProblem] = useState(false);
    const handleSubscriptionStatus = useCallback((status: TenantSubscriptionStatus) => {
        setUploadsAllowed(status.submissionAllowed);
        const administratorProblem = status.isAdmin && (!status.submissionAllowed || Boolean(status.health));
        setConfigurationProblem(administratorProblem);
        if (administratorProblem) setVersionOpen(false);
    }, []);
    const [hasSubmissions, setHasSubmissions] = useState(false);
    const [restoring, setRestoring] = useState(true);
    const [lastTenantHost, setLastTenantHost] = useState<string>();
    const [signInRequired, setSignInRequired] = useState(false);
    const [newCustomer, setNewCustomer] = useState(false);
    const [connectionError, setConnectionError] = useState("");
    const [disconnecting, setDisconnecting] = useState(false);
    const [theme, setTheme] = useState<"light" | "dark">(addOnUISdk.app.ui.theme === "dark" ? "dark" : "light");
    const blockFixedActivity = useCallback(() => {
        fixedActivityBlockedRef.current = true;
        setFixedActivityBlocked(true);
        settingsRef.current = null;
        setSettings(null);
        setVersionOpen(false);
        setUploadsAllowed(false);
    }, []);
    const showDisabled = useCallback((host: string) => {
        disabledHostRef.current = host;
        settingsRef.current = null;
        setDisabledHost(host);
        setSettings(null);
        setConnectionError("");
        setVersionOpen(false);
        setConfigurationProblem(false);
        setSubmitting(false);
        setVersionBusy(false);
        setHealthBusy(false);
        setNewCustomer(false);
    }, []);
    const showNewCustomer = useCallback(() => {
        settingsRef.current = null;
        disabledHostRef.current = undefined;
        setSettings(null);
        setDisabledHost(undefined);
        setLastTenantHost(undefined);
        setSignInRequired(false);
        setConnectionExpired(false);
        setConnectionError("");
        setVersionOpen(false);
        setUploadsAllowed(true);
        setConfigurationProblem(false);
        setHasSubmissions(false);
        setNewCustomer(true);
    }, []);
    useEffect(() => {
        let cancelled = false;
        let host: string | undefined;
        async function restore() {
            const storage = addOnUISdk.instance.clientStorage;
            if (SERVICE_MODE === "singleTenant") return restoreRememberedFixedSession(storage);
            const remembered = await rememberedTenantHost(storage);
            if (cancelled) return null;
            if (remembered === null) {
                showNewCustomer();
                return null;
            }
            host = remembered;
            if (!host || cancelled) return null;
            setLastTenantHost(host);
            setSignInRequired(true);
            return restoreRememberedTenantSession(storage, host);
        }
        restore().then(value => {
            if (!cancelled && !disabledHostRef.current && !fixedActivityBlockedRef.current) setSettings(value);
        }).catch(async error => {
            if (cancelled) return;
            if (host && isOrganizationDisabled(error)) showDisabled(host);
            else if (host && isTenantNotConfigured(error)) {
                try {
                    await forgetTenantBrowserReference(addOnUISdk.instance.clientStorage, host);
                    if (!cancelled) showNewCustomer();
                } catch (resetError) {
                    if (!cancelled) setConnectionError(errorMessage(resetError));
                }
            }
            else setConnectionError(errorMessage(error));
        })
            .finally(() => { if (!cancelled) setRestoring(false); });
        return () => { cancelled = true; };
    }, [addOnUISdk, showDisabled, showNewCustomer]);
    useEffect(() => onOrganizationDisabled(rejected => {
        const current = settingsRef.current;
        if (SERVICE_MODE === "multiTenant" && current?.tenantConnection &&
            rejected.workfrontHost === current.workfrontHost && rejected.imsOrgId === current.imsOrgId &&
            rejected.tenantConnection?.tenantId === current.tenantConnection.tenantId &&
            rejected.tenantConnection.connectionId === current.tenantConnection.connectionId) {
            showDisabled(current.workfrontHost);
        }
    }), [showDisabled]);
    async function leaveDisabled(accountDeleted: boolean) {
        const host = disabledHostRef.current;
        if (!host) return;
        await forgetTenantBrowserReference(addOnUISdk.instance.clientStorage, host);
        if (accountDeleted) {
            showNewCustomer();
            return;
        }
        disabledHostRef.current = undefined;
        setDisabledHost(undefined);
        setLastTenantHost(host);
        setSignInRequired(false);
        setConnectionExpired(false);
    }
    async function disconnect() {
        if (disconnecting || healthBusy || cleanupBusy || versionBusy || submitting) return;
        setDisconnecting(true);
        setConnectionError("");
        try {
            if (SERVICE_MODE === "singleTenant") {
                await disconnectRememberedFixedSession(addOnUISdk.instance.clientStorage, settings ?? undefined);
            } else if (settings?.tenantConnection) {
                await disconnectRememberedTenantSession(addOnUISdk.instance.clientStorage, settings.workfrontHost, settings);
                setLastTenantHost(settings.workfrontHost);
                setSignInRequired(false);
            } else {
                await disconnectRememberedSession(addOnUISdk.instance.clientStorage, settings ?? undefined);
            }
            setSettings(null);
            setConnectionExpired(false);
            setVersionOpen(false);
            setSubmitting(false);
            setUploadsAllowed(true);
            setConfigurationProblem(false);
        } catch (error) {
            setConnectionError(`Disconnect could not be confirmed: ${errorMessage(error)}`);
        } finally { setDisconnecting(false); }
    }
    useEffect(() => {
        const changeTheme = (event: { theme: string }) => setTheme(event.theme === "dark" ? "dark" : "light");
        addOnUISdk.app.on(AppEvent.themechange, changeTheme);
        return () => addOnUISdk.app.off(AppEvent.themechange, changeTheme);
    }, [addOnUISdk]);
    const submissionContent = <>
        {!submitting && (SERVICE_MODE === "multiTenant" || settings) && <SubmissionVersions sdk={addOnUISdk} settings={settings} revision={receiptRevision}
            onOpen={setVersionOpen} onHistoryLoaded={setHasSubmissions}
            onBusyChange={setVersionBusy} externalBusy={healthBusy || cleanupBusy} uploadsAllowed={uploadsAllowed}
            onChanged={() => setReceiptRevision(value => value + 1)} />}
        {versionOpen ? null : restoring ? <LoadingIndicator label="Restoring your Workfront connection..." /> :
            fixedActivityBlocked ? <p role="alert">This installation is preparing uninstall. Use administrator cleanup below to reconcile its status.</p> :
            settings ? uploadsAllowed || !settings.tenantConnection ? <ApprovalForm settings={settings} sdk={addOnUISdk}
                onReconnect={value => {
                    if (!disabledHostRef.current) {
                        settingsRef.current = value;
                        setConnectionExpired(false); setSettings(value);
                    }
                }}
                onSessionExpiredChange={setConnectionExpired} disconnecting={disconnecting} interactionDisabled={versionBusy || healthBusy || cleanupBusy}
                uploadsAllowed={uploadsAllowed} healthRevision={healthRevision}
                hasSubmissions={hasSubmissions} onSubmittingChange={setSubmitting}
                onReceiptSaved={() => setReceiptRevision(value => value + 1)} /> : null :
                <ConnectionSettings sdk={addOnUISdk} disabled={cleanupBusy}
                    initialHost={lastTenantHost} signInRequired={signInRequired}
                    newCustomer={newCustomer} onUnregistered={showNewCustomer}
                    onDisabled={showDisabled}
                    onConnect={value => {
                        if (!disabledHostRef.current && !fixedActivityBlockedRef.current) {
                            settingsRef.current = value;
                            setConnectionError(""); setConnectionExpired(false); setUploadsAllowed(true); setConfigurationProblem(false); setNewCustomer(false); setSettings(value);
                        }
                    }} />}
    </>;
    return <Theme system="express" scale="medium" color={theme}>
        <main className="container" data-theme={theme}>
            <div className="panel-content">
            <header className="panel-header">
                <span className="eyebrow">Workfront approvals</span>
                <h1>{disabledHost ? "Organization access" : configurationProblem ? "Workfront configuration" : settings ? "Submit for approval" : "Connect to Workfront"}</h1>
                <p className="hint">{disabledHost ? "Your organization's normal integration access is blocked." :
                    configurationProblem ? "Review this connection's administrator configuration." :
                    "Send your Express content for review with Workfront and Frame.io."}</p>
            </header>
            {connectionError && <p role="alert" className="error">{connectionError}</p>}
            {SERVICE_MODE === "singleTenant" && !settings && connectionError && <Button variant="secondary" disabled={disconnecting} onClick={disconnect}>
                {disconnecting && <ProgressCircle slot="icon" size="s" indeterminate label="Disconnecting" />}
                {disconnecting ? "Disconnecting..." : "Forget saved connection"}
            </Button>}
            {disabledHost ? <OrganizationDisabled key={disabledHost} host={disabledHost} oauth={addOnUISdk.app.oauth}
                onAccountDeleted={() => forgetTenantBrowserReference(addOnUISdk.instance.clientStorage, disabledHost)}
                onLeave={leaveDisabled} /> : settings?.tenantConnection ? <SubscriptionHealth
                key={`${settings.tenantConnection.tenantId}/${settings.tenantConnection.connectionId}`}
                settings={settings} oauth={addOnUISdk.app.oauth} disabled={submitting || versionBusy || disconnecting || cleanupBusy}
                onBusyChange={setHealthBusy} onStatusChange={handleSubscriptionStatus} onChecked={refreshHealthAdmission}>
                {submissionContent}</SubscriptionHealth> : submissionContent}
            {SERVICE_MODE === "singleTenant" && <FixedInstallationManagement sdk={addOnUISdk}
                disabled={submitting || versionBusy || healthBusy || disconnecting}
                onBusyChange={setCleanupBusy} onActivityBlocked={blockFixedActivity} />}
            </div>
            {settings && <ConnectedWorkfront host={settings.workfrontHost}
                label={settings.oauthExpiresAt === undefined ? "Developer connection" :
                    connectionExpired ? "Session expired" : "Connected to Workfront"}
                disabled={submitting || versionBusy || healthBusy || cleanupBusy} disconnecting={disconnecting} onDisconnect={disconnect} />}
        </main>
    </Theme>;
}
