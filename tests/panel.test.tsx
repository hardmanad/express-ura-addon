import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import type { SubmissionItem } from "../src/workflows/submit";
import { WorkfrontClient } from "../src/services/workfront";
import ProjectSearch from "../src/components/ProjectSearch";
import SubmissionResults from "../src/components/SubmissionResults";
import { submissionLookupError, DocumentDeletionConsent, DocumentLookupMessage } from "../src/components/DocumentDeletion";
import { IntegrationError } from "../src/services/http";
import SubmissionVersions, { DocumentCards, GroupRecallActions, MultiPageNotice, VersionActions } from "../src/components/SubmissionVersions";
import { collectDocumentLinks } from "../src/workflows/document-links";
import type { SubmissionGroup } from "../src/contracts/versioning";
import ConnectionSettings, { ConnectedWorkfront, MultiTenantConnection, SignInDiagnosticResults } from "../src/components/ConnectionSettings";
import type { SignInDiagnosticReport } from "../src/services/diagnostics";
import * as diagnostics from "../src/services/diagnostics";
import * as authentication from "../src/services/auth";
import * as sessions from "../src/services/session";
import * as tenantSetup from "../src/services/tenant-setup";
import { TenantSetupResults, TenantSetupFailure, TenantRegistrationResults, TenantSubscriptionResults, TenantTemplateResults } from "../src/components/TenantSetup";
import { SubscriptionHealthView } from "../src/components/SubscriptionHealth";
import type { TenantSubscriptionHealth, TenantSubscriptionStatus } from "../src/contracts/tenancy";
import defaultDeployment from "../src/deployment.defaults.json";

const buttonActions = vi.hoisted(() => new Map<string, () => void | Promise<void>>());
const startupEffects = vi.hoisted(() => ({ current: undefined as React.EffectCallback[] | undefined }));
const initialConnection = vi.hoisted(() => ({ current: undefined as import("../src/config").ConnectionSettings | undefined }));
const initialDisabled = vi.hoisted(() => ({ host: undefined as string | undefined, calls: 0 }));

vi.mock("react", async importOriginal => {
    const actual = await importOriginal<typeof import("react")>();
    return { ...actual, useState: <S,>(initial?: S | (() => S)) => {
        if (initialDisabled.host && initialDisabled.calls++ === 1) {
            const host = initialDisabled.host;
            initialDisabled.host = undefined;
            return actual.useState(host);
        }
        if (initialConnection.current) {
            const settings = initialConnection.current;
            initialConnection.current = undefined;
            return actual.useState(settings);
        }
        return actual.useState(initial);
    }, useEffect: (effect: React.EffectCallback, dependencies?: React.DependencyList) => {
        if (startupEffects.current) startupEffects.current.push(effect);
        else actual.useEffect(effect, dependencies);
    } };
});
vi.mock("@spectrum-web-components/theme/express/scale-medium.js", () => ({}));
vi.mock("@spectrum-web-components/theme/express/theme-light.js", () => ({}));
vi.mock("@spectrum-web-components/theme/express/theme-dark.js", () => ({}));
vi.mock("@swc-react/theme", () => ({ Theme: ({ children }: React.PropsWithChildren) => <>{children}</> }));

describe("mode-specific sign-in experience", () => {
    it("replaces every normal app operation and footer with the disabled screen before administrator verification", async () => {
        try {
            vi.stubGlobal("__ADDON_DEPLOYMENT__", { ...defaultDeployment, serviceMode: "multiTenant" });
            vi.resetModules();
            const { default: App } = await import("../src/components/App");
            initialDisabled.host = "customer.my.workfront.adobe.com";
            initialDisabled.calls = 0;
            const html = renderToStaticMarkup(<App addOnUISdk={{
                app: { ui: { theme: "light" }, oauth: { authorize: vi.fn() } }, instance: { clientStorage: {} }
            } as AddOnSDKAPI} />);
            expect(html).toContain("Your organization has been disabled");
            expect(html).toContain("Sign in to verify administrator access");
            for (const forbidden of ["Submit for approval", "Sign in to registered instance",
                'class="connection-footer"', "Documents", "Delete organization and add-on data"]) {
                expect(html).not.toContain(forbidden);
            }
        } finally {
            initialDisabled.host = undefined;
            vi.unstubAllGlobals(); vi.resetModules();
        }
    });

    it("routes a suspended registered-instance sign-in to disabled handling without treating other denials as suspension", async () => {
        const sdk = { app: { oauth: { authorize: vi.fn() } }, instance: { clientStorage: {} } } as AddOnSDKAPI;
        const onDisabled = vi.fn();
        const onConnect = vi.fn();
        const signIn = vi.spyOn(sessions, "startRememberedTenantSession");
        try {
            for (const code of ["TENANT_CONNECTION_SUSPENDED", "WORKFRONT_ACCESS_DENIED"]) {
                buttonActions.clear();
                signIn.mockRejectedValueOnce(new IntegrationError("Synthetic denied connection", code));
                renderToStaticMarkup(<MultiTenantConnection sdk={sdk} onConnect={onConnect}
                    onDisabled={onDisabled} initialHost="customer.my.workfront.adobe.com" signInRequired />);
                await buttonActions.get("Sign in again")?.();
            }
            expect(onDisabled).toHaveBeenCalledExactlyOnceWith("customer.my.workfront.adobe.com");
            expect(onConnect).not.toHaveBeenCalled();
        } finally { vi.restoreAllMocks(); }
    });

    it("renders one app-level footer outside scrolling and health-gated content, even before submission forms mount", async () => {
        try {
            vi.stubGlobal("__ADDON_DEPLOYMENT__", { ...defaultDeployment, serviceMode: "multiTenant" });
            vi.resetModules();
            const { default: App } = await import("../src/components/App");
            initialConnection.current = {
                workfrontHost: "customer.my.workfront.adobe.com", workfrontToken: "synthetic",
                workfrontTokenType: "Bearer", invocationToken: "synthetic", imsOrgId: defaultDeployment.imsOrgId,
                proxyUrl: `${defaultDeployment.proxyBaseUrl}/approval-proxy`,
                workfrontProxyUrl: `${defaultDeployment.proxyBaseUrl}/workfront-proxy`,
                oauthExpiresAt: Date.now() + 3600000,
                tenantConnection: { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" }
            };
            const html = renderToStaticMarkup(<App addOnUISdk={{
                app: { ui: { theme: "dark" }, oauth: { authorize: vi.fn() } }, instance: { clientStorage: {} }
            } as AddOnSDKAPI} />);
            expect(html.match(/class="connection-footer"/g)).toHaveLength(1);
            expect(html).toContain('class="panel-content"');
            expect(html).toContain("Connecting to Workfront");
            expect(html).toContain("Connected to Workfront");
            expect(html).toMatch(/<\/div><footer class="connection-footer"/);
            expect(html).toMatch(/<\/footer><\/main>$/);
        } finally {
            initialConnection.current = undefined;
            vi.unstubAllGlobals(); vi.resetModules();
        }
    });

    it("automatically restores the last tenant on app startup instead of restoring the legacy session or opening OAuth", async () => {
        const effects: React.EffectCallback[] = [];
        let cleanup: ReturnType<React.EffectCallback>;
        try {
            vi.stubGlobal("__ADDON_DEPLOYMENT__", { ...defaultDeployment, serviceMode: "multiTenant" });
            vi.resetModules();
            const selected = await import("../src/services/session");
            const host = "customer.my.workfront.adobe.com";
            const remembered = vi.spyOn(selected, "rememberedTenantHost").mockResolvedValue(host);
            const restore = vi.spyOn(selected, "restoreRememberedTenantSession").mockResolvedValue(null);
            const legacy = vi.spyOn(selected, "restoreRememberedSession");
            startupEffects.current = effects;
            const { default: App } = await import("../src/components/App");
            const storage = {};
            const authorize = vi.fn();
            const html = renderToStaticMarkup(<App addOnUISdk={{
                app: { ui: { theme: "light" }, oauth: { authorize } }, instance: { clientStorage: storage }
            } as AddOnSDKAPI} />);
            expect(html).toContain("Restoring your Workfront connection");
            expect(html).not.toContain("Sign in to registered instance");
            expect(html).not.toContain('class="connection-footer"');
            cleanup = effects[0]!();
            await vi.waitFor(() => expect(restore).toHaveBeenCalledExactlyOnceWith(storage, host));
            expect(remembered).toHaveBeenCalledExactlyOnceWith(storage);
            expect(legacy).not.toHaveBeenCalled();
            expect(authorize).not.toHaveBeenCalled();
        } finally {
            if (typeof cleanup === "function") cleanup();
            startupEffects.current = undefined;
            vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules();
        }
    });

    it("prefills the expired connection and offers fresh OAuth sign-in instead of manual resume", async () => {
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        const storage = {};
        const signIn = vi.spyOn(sessions, "startRememberedTenantSession").mockRejectedValue(new Error("Synthetic OAuth cancellation"));
        try {
            buttonActions.clear();
            const html = renderToStaticMarkup(<MultiTenantConnection sdk={{
                app: { oauth }, instance: { clientStorage: storage }
            } as AddOnSDKAPI} onConnect={vi.fn()} initialHost="customer.my.workfront.adobe.com" signInRequired />);
            expect(html).toContain("time to sign in again");
            expect(html).toContain('value="customer"');
            expect(html).toContain("Sign in again");
            expect(html).not.toContain("Resume saved");
            expect(html).not.toContain("Disconnect");
            await buttonActions.get("Sign in again")?.();
            expect(signIn).toHaveBeenCalledExactlyOnceWith(oauth, storage, "customer.my.workfront.adobe.com");
        } finally { vi.restoreAllMocks(); }
    });

    it("keeps Disconnect in the collapsed connection footer, out of keyboard navigation until expanded", () => {
        const onDisconnect = vi.fn();
        const props = { host: "customer.my.workfront.adobe.com", label: "Connected to Workfront",
            disabled: false, disconnecting: false, onDisconnect };
        buttonActions.clear();
        const html = renderToStaticMarkup(<ConnectedWorkfront {...props} />);
        expect(html).toMatch(/^<footer class="connection-footer"/);
        expect(html).toContain('aria-expanded="false"');
        expect(html).toContain('aria-controls="workfront-connection-actions"');
        expect(html).toContain('id="workfront-connection-actions"');
        expect(html).toContain('aria-hidden="true"');
        expect(html).toContain(props.host);
        expect(html).toContain(props.label);
        expect(html.indexOf("Disconnect")).toBeGreaterThan(html.indexOf('id="workfront-connection-actions"'));
        expect(onDisconnect).not.toHaveBeenCalled();
        expect(renderToStaticMarkup(<ConnectedWorkfront {...props} disabled />))
            .toMatch(/<button[^>]*disabled[^>]*>Disconnect/);
    });

    it("promotes tenant sign-in without a disclosure and excludes all legacy sign-in controls, even in developer mode", async () => {
        const sdk = { app: { oauth: { authorize: vi.fn() } } } as AddOnSDKAPI;
        try {
            for (const serviceMode of ["singleTenant", "multiTenant"]) {
                vi.stubGlobal("__ADDON_DEPLOYMENT__", { ...defaultDeployment, serviceMode });
                vi.resetModules();
                const { default: SelectedConnection } = await import("../src/components/ConnectionSettings");
                const html = renderToStaticMarkup(<SelectedConnection sdk={sdk} onConnect={vi.fn()} developerMode />);
                if (serviceMode === "multiTenant") {
                    expect(html).toContain("Connect your Workfront instance");
                    expect(html.indexOf("Sign in to registered instance")).toBeLessThan(html.indexOf("<details"));
                    expect(html).toContain("Set up a new Workfront instance (administrator only)");
                    for (const label of ["Check panel-only sign-in", "Developer connection", "Remember this browser for up to 30 days",
                        "Open experimental submission form", "experimental", 'id="workfront-token"']) expect(html).not.toContain(label);
                } else {
                    expect(html).toContain("Your review workflow, connected");
                    expect(html).toContain("Check panel-only sign-in");
                    expect(html).toContain("Developer connection");
                    expect(html).not.toContain("Sign in to registered instance");
                }
            }
        } finally { vi.unstubAllGlobals(); vi.resetModules(); }
    });
});

describe("exception-only administrator configuration", () => {
    const checkedAt = 1700000000000;
    const health = (): TenantSubscriptionHealth => ({
        tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa",
        imsOrgId: "000000000000000000000002@AdobeOrg", workfrontHost: "customer.my.workfront.com",
        monitoringMode: "authenticated", maxAgeMs: 86400000, status: "healthy",
        submissionAllowed: true, possibleGapSince: null,
        subscriptions: (["DOCU", "DOCV"] as const).map(objCode => ({
            objCode, eventType: "DELETE", status: "healthy", checkedAt, lastHealthyAt: checkedAt,
            message: "Configuration verified.", firstObservedAt: null, lastObservedAt: null, repairStatus: "idle"
        }))
    });

    const status = (isAdmin: boolean, submissionAllowed: boolean): TenantSubscriptionStatus => {
        const { tenantId, connectionId, imsOrgId, workfrontHost } = health();
        return { tenantId, connectionId, imsOrgId, workfrontHost, isAdmin, submissionAllowed };
    };
    function renderStatus(value?: TenantSubscriptionStatus, error?: unknown, busy = false) {
        return renderToStaticMarkup(<SubscriptionHealthView status={value} error={error} busy={busy} disabled={false}
            repairOpen={false} repairUncertain={false} onCheck={vi.fn()} onRepair={vi.fn()}
            onConfirmRepair={vi.fn()}>
            <form>Normal submission form</form><p>Saved submission data</p>
        </SubscriptionHealthView>);
    }

    it("renders no health area or controls for healthy ordinary users or administrators", () => {
        for (const isAdmin of [false, true]) {
            const html = renderStatus(status(isAdmin, true));
            expect(html).toBe("<form>Normal submission form</form><p>Saved submission data</p>");
        }
    });

    it("gives affected ordinary users only a generic administrator-configuration message and no repair diagnostics", () => {
        const html = renderStatus(status(false, false));
        expect(html).toContain("Ask your Workfront system administrator to sign in");
        expect(html).toContain("New file and version uploads");
        expect(html).toContain("Saved submission data");
        for (const text of ["DOCU", "DOCV", "Repair subscriptions", "Sign in and repair", "Last checked", "notification"]) {
            expect(html).not.toContain(text);
        }
    });

    it("replaces all administrator submission content with only the actual problems and recovery controls", () => {
        const detail = health();
        detail.status = "attention_required";
        detail.submissionAllowed = false;
        detail.subscriptions[1] = {
            ...detail.subscriptions[1]!, status: "missing", repairStatus: "required",
            message: "The document-version deletion subscription is missing."
        };
        const html = renderStatus({ ...status(true, false), health: detail });
        expect(html).toContain("Fix Workfront administrator configuration");
        expect(html).toContain("DOCV / DELETE");
        expect(html).toContain("deletion subscription is missing");
        expect(html).toContain("Repair subscriptions");
        expect(html).toContain("Check again");
        expect(html).not.toContain("DOCU / DELETE");
        expect(html).not.toContain("Normal submission form");
        expect(html).not.toContain("Saved submission data");
        expect(html).not.toContain("First genuine notification");
    });

    it("shows failed verification and safe request diagnostics to admins even when ordinary users can still submit", () => {
        const detail = health();
        detail.status = "unavailable";
        detail.subscriptions[1] = {
            ...detail.subscriptions[1]!, status: "unavailable",
            message: "The subscription check was inconclusive.",
            diagnostic: { stage: "list", code: "SUBSCRIPTION_RESPONSE_INVALID", httpStatus: 200, reason: "inconsistent_pagination" }
        };
        const html = renderStatus({ ...status(true, true), health: detail });
        expect(html).toContain("Check Workfront administrator configuration");
        expect(html).toContain("DOCV / DELETE");
        expect(html).toContain("Search the subscription list");
        expect(html).toContain("pagination could not be verified");
        expect(html).toContain("HTTP 200");
        expect(html).toContain("SUBSCRIPTION_RESPONSE_INVALID");
        expect(html).toContain("Ordinary users can still submit");
        expect(html).toContain("Check again");
        expect(html).not.toContain("DOCU / DELETE");
        expect(html).not.toContain("Normal submission form");
        expect(html).not.toContain("Saved submission data");
        expect(html).not.toContain("before new files or versions can be uploaded");
        expect(renderStatus(status(false, true))).toBe("<form>Normal submission form</form><p>Saved submission data</p>");
        delete detail.subscriptions[1].diagnostic;
        expect(renderStatus({ ...status(true, true), health: detail })).toContain("The subscription check was inconclusive");
    });

    it("keeps a verified administrator's submission data hidden when the check itself fails", () => {
        const html = renderStatus(status(true, true), new IntegrationError("A usable administrator session is required.", "SUBSCRIPTION_SESSION_UNAVAILABLE"));
        expect(html).toContain("Check Workfront administrator configuration");
        expect(html).not.toContain("Normal submission form");
        expect(html).not.toContain("Saved submission data");
    });

    it("does not flash submission content before role verification or expose diagnostic errors to ordinary users", () => {
        expect(renderStatus()).toContain("Connecting to Workfront");
        expect(renderStatus()).not.toContain("Normal submission form");
        const error = new IntegrationError("Sensitive admin diagnostic about DOCV", "SUBSCRIPTION_CONFIGURATION_MISMATCH");
        const html = renderStatus(status(false, true), error);
        expect(html).toContain("connection status could not be checked");
        expect(html).not.toContain("Sensitive admin diagnostic");
        expect(html).not.toContain("DOCV");
        expect(html).toContain("Normal submission form");
    });

    it("disables repair while a prior outcome is uncertain without offering a blind repeat", () => {
        const detail = health();
        detail.status = "unknown";
        detail.submissionAllowed = false;
        detail.subscriptions[0] = { ...detail.subscriptions[0]!, status: "unknown", repairStatus: "unknown" };
        const html = renderStatus({ ...status(true, false), health: detail });
        expect(html).toMatch(/<button[^>]*disabled[^>]*>Repair subscriptions<\/button>/);
        expect(html).toContain("reconcile its status before attempting another repair");
        expect(html).not.toContain("Normal submission form");
    });
});

describe("multi-tenant administrator preflight", () => {
    it("opens the role-aware panel after sign-in without requiring upload readiness before administrators can repair it", async () => {
        const settings = {
            workfrontHost: "customer.my.workfront.com", imsOrgId: "000000000000000000000002@AdobeOrg",
            workfrontProxyUrl: "https://example.adobeioruntime.net/api/v1/web/project/workfront-proxy",
            proxyUrl: "https://example.adobeioruntime.net/api/v1/web/project/approval-proxy",
            invocationToken: "individual", workfrontToken: "individual", workfrontTokenType: "Bearer" as const,
            tenantConnection: { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" }
        };
        const connect = vi.spyOn(sessions, "startRememberedTenantSession").mockResolvedValue(settings);
        const admission = vi.spyOn(WorkfrontClient.prototype, "getTenantSubmissionContext")
            .mockRejectedValue(new Error("New uploads are not ready."));
        const onConnect = vi.fn();
        try {
            vi.spyOn(tenantSetup, "workfrontHostFromSubdomain").mockReturnValue(settings.workfrontHost);
            buttonActions.clear();
            renderToStaticMarkup(<MultiTenantConnection sdk={{
                app: { oauth: { authorize: vi.fn() } }, instance: { clientStorage: {} }
            } as AddOnSDKAPI} onConnect={onConnect} />);
            await buttonActions.get("Sign in to registered instance")?.();
            expect(connect).toHaveBeenCalledTimes(1);
            expect(onConnect).toHaveBeenCalledExactlyOnceWith(settings);
            expect(admission).not.toHaveBeenCalled();
        } finally { vi.restoreAllMocks(); }
    });

    it("offers shared metadata deletion only after a document notification and explicit agreement", () => {
        const deletion = {
            submissionId: "550e8400-e29b-41d4-a716-446655440000", documentId: "d".repeat(32), documentVersionId: "e".repeat(32),
            workfrontHost: "example.my.workfront.adobe.com", reason: "document" as const, eventTime: { epochSecond: 1700000000, nano: 0 }
        };
        const props = { busy: false, onReview: vi.fn(), onCancel: vi.fn(), onConfirm: vi.fn() };
        expect(renderToStaticMarkup(<DocumentDeletionConsent {...props} confirming={false} />)).toBe("");
        expect(renderToStaticMarkup(<DocumentDeletionConsent {...props} deletion={{ ...deletion, reason: "version" }} confirming />)).toBe("");
        const html = renderToStaticMarkup(<DocumentDeletionConsent {...props} deletion={deletion} confirming={false} />);
        expect(html).toContain("Workfront reported");
        expect(html).toContain("Review deleted document");
        expect(html).not.toContain("Agree and delete metadata");
        const confirmation = renderToStaticMarkup(<DocumentDeletionConsent {...props} deletion={deletion} confirming />);
        expect(confirmation).toContain("If it has not been restored");
        expect(confirmation).toContain("for everyone");
        expect(confirmation).toContain("Agree and delete metadata");
        expect(confirmation).toContain("Keep metadata");
        expect(confirmation).not.toContain("Remove saved link");
    });
    it("renders a single document entry for repeated version receipts, in the main cards without a cleanup disclosure", () => {
        const settings = { workfrontHost: "example.my.workfront.adobe.com", workfrontTokenType: "Bearer" as const };
        const receipt = {
            ...settings, submissionId: "submission", documentId: "document", documentVersionId: "version",
            fileName: "Campaign.png", submittedAt: "2026-12-15T12:00:00Z", format: "png" as const, scope: "entireDocument" as const
        };
        const group: SubmissionGroup = { id: "group", sourceDocumentId: "source", projectId: "project", projectName: "Project",
            format: "png", scope: "entireDocument", pageCount: 1, revision: 1, files: [{
                ...receipt, artifactId: "artifact", templateId: "template"
            }] };
        const receipts = [receipt, { ...receipt, submissionId: "older", documentVersionId: "older" }];
        for (const groups of [[], [group, { ...group, id: "second-group" }]]) {
            const html = renderToStaticMarkup(<DocumentCards groups={groups} links={collectDocumentLinks(settings, receipts, groups)}
                details={link => <span>{link.fileName}</span>} actions={() => <button>Submit new version</button>} />);
            expect(html.match(/Campaign\.png/g)).toHaveLength(1);
            expect(html.match(/class="result-card"/g)).toHaveLength(1);
            expect(html).not.toContain("<details");
            expect(html).not.toContain("Saved submission links and cleanup");
            expect(html).not.toContain("Remove");
        }
        const unfinished = { ...group, files: [], attempt: { id: "unfinished", state: "partial" as const, items: [] } };
        expect(renderToStaticMarkup(<DocumentCards groups={[unfinished]} links={[]} details={() => null}
            actions={() => <button>Resume unfinished update</button>} />)).toContain("Resume unfinished update");
    });
    it("shows selectable registered-instance templates and loaded detail without enabling approval creation", () => {
        const template = { templateId: "template-1", name: "Design review", stages: [] };
        const html = renderToStaticMarkup(<TenantTemplateResults
            templates={[template]} template={template} busy={false} onSelect={vi.fn()} />);
        expect(html).toContain('id="tenant-approval-template"');
        expect(html).toContain('value="template-1" selected=""');
        expect(html).toContain("Template details loaded: Design review");
        expect(html).toContain("No approval was created");
        expect(html).not.toContain("Submit for Approval");
        expect(renderToStaticMarkup(<TenantTemplateResults
            templates={[template]} busy onSelect={vi.fn()} />)).toMatch(/<select[^>]*disabled/);
    });
    it("reports an empty authorized template list explicitly without offering a nonexistent selection", () => {
        const html = renderToStaticMarkup(<TenantTemplateResults templates={[]} busy={false} onSelect={vi.fn()} />);
        expect(html).toContain("No approval templates are available to this account");
        expect(html).not.toContain("<select");
        expect(html).not.toContain("Template details loaded");
    });
    it("defaults to remembered sign-in, removes manual resume/disconnect, and serializes sign-in against administrator setup", async () => {
        let finish: ((error: Error) => void) | undefined;
        const resume = vi.spyOn(sessions, "restoreRememberedTenantSession");
        const remember = vi.spyOn(sessions, "startRememberedTenantSession").mockReturnValue(
            new Promise((resolve, reject) => { finish = reject; }));
        const disconnect = vi.spyOn(sessions, "disconnectRememberedTenantSession");
        const connect = vi.spyOn(tenantSetup, "connectRegisteredTenant");
        const provision = vi.spyOn(tenantSetup, "provisionTenantSubscriptions");
        const storage = {};
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        try {
            vi.spyOn(tenantSetup, "workfrontHostFromSubdomain").mockReturnValue("customer.my.workfront.adobe.com");
            buttonActions.clear();
            const html = renderToStaticMarkup(<MultiTenantConnection sdk={{
                app: { oauth }, instance: { clientStorage: storage }
            } as AddOnSDKAPI} onConnect={vi.fn()} />);
            expect(html).toContain("Remember this registered-instance account for up to 30 days");
            expect(html).toContain("reconnects automatically for up to 30 days");
            expect(html).toContain("may differ from your current Express account");
            expect(html).not.toContain("I want to continue with the Adobe account previously saved");
            expect(html).not.toContain("Resume saved registered-instance account");
            expect(html).not.toContain("Disconnect saved registered-instance account");
            expect(html).toMatch(/<input type="checkbox"[^>]*checked/);
            expect(resume).not.toHaveBeenCalled();
            expect(remember).not.toHaveBeenCalled();
            const pending = buttonActions.get("Sign in to registered instance")?.();
            await buttonActions.get("Sign in to registered instance")?.();
            await buttonActions.get("Sign in and set up deletion subscriptions")?.();
            await buttonActions.get("Resume saved registered-instance account")?.();
            expect(remember).toHaveBeenCalledExactlyOnceWith(oauth, storage, "customer.my.workfront.adobe.com");
            expect(disconnect).not.toHaveBeenCalled();
            expect(connect).not.toHaveBeenCalled();
            expect(provision).not.toHaveBeenCalled();
            expect(resume).not.toHaveBeenCalled();
            finish?.(new Error("Synthetic sign-in cancellation"));
            await pending;
        } finally {
            vi.restoreAllMocks();
        }
    });

    it("locks competing authentication while registered-instance remembered sign-in is pending", async () => {
        let fail: ((error: Error) => void) | undefined;
        const connect = vi.spyOn(sessions, "startRememberedTenantSession").mockReturnValue(
            new Promise((resolve, reject) => { fail = reject; }));
        const preflight = vi.spyOn(tenantSetup, "beginTenantSetup");
        const remember = vi.spyOn(sessions, "startRememberedSession");
        const disconnect = vi.spyOn(sessions, "disconnectRememberedSession");
        const onConnect = vi.fn();
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        try {
            vi.spyOn(tenantSetup, "workfrontHostFromSubdomain").mockReturnValue("customer.my.workfront.adobe.com");
            buttonActions.clear();
            const storage = {};
            const html = renderToStaticMarkup(<MultiTenantConnection sdk={{ app: { oauth }, instance: { clientStorage: storage } } as AddOnSDKAPI} onConnect={onConnect} />);
            expect(html).toContain("Administrator rights are not required");
            expect(html).not.toContain("Register this Workfront connection");
            const click = buttonActions.get("Sign in to registered instance");
            expect(click).toBeDefined();
            const pending = click?.();
            await click?.();
            await buttonActions.get("Connect to Workfront")?.();
            await buttonActions.get("Sign in and check administrator setup")?.();
            expect(connect).toHaveBeenCalledExactlyOnceWith(oauth, storage, "customer.my.workfront.adobe.com");
            expect(preflight).not.toHaveBeenCalled();
            expect(remember).not.toHaveBeenCalled();
            expect(disconnect).not.toHaveBeenCalled();
            expect(onConnect).not.toHaveBeenCalled();
            fail?.(new Error("Synthetic denied access"));
            await pending;
        } finally {
            vi.restoreAllMocks();
        }
    });
    it("distinguishes persistent registration from submission readiness and retained administrator authorization", () => {
        const html = renderToStaticMarkup(<TenantRegistrationResults report={{
            requestId: "registration", data: {
                serviceMode: "multiTenant", registered: true,
                tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa",
                imsOrgId: "000000000000000000000002@AdobeOrg", workfrontHost: "customer.my.workfront.com",
                submission: {
                    allowed: false, code: "TENANT_SUBMISSION_NOT_READY",
                    message: "Not provisioned.", deliveryStatus: "unverified"
                }
            }
        }} />);
        expect(html).toContain("Workfront connection registered");
        expect(html).toContain("No administrator token is stored");
        expect(html).toContain("Complete deletion subscription setup below");
        expect(html).toContain("sign in above to open the submission panel");
    });
    it("requires explicit administrator consent for provisioning and locks all competing sign-ins", async () => {
        let fail: ((error: Error) => void) | undefined;
        const provision = vi.spyOn(tenantSetup, "provisionTenantSubscriptions").mockReturnValue(
            new Promise((resolve, reject) => { fail = reject; }));
        const connect = vi.spyOn(tenantSetup, "connectRegisteredTenant");
        const preflight = vi.spyOn(tenantSetup, "beginTenantSetup");
        const remember = vi.spyOn(sessions, "startRememberedSession");
        const onConnect = vi.fn();
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        try {
            vi.spyOn(tenantSetup, "workfrontHostFromSubdomain").mockReturnValue("customer.my.workfront.adobe.com");
            buttonActions.clear();
            const html = renderToStaticMarkup(<MultiTenantConnection sdk={{ app: { oauth } } as AddOnSDKAPI} onConnect={onConnect} />);
            expect(html).toContain("This changes subscription configuration, not documents");
            expect(provision).not.toHaveBeenCalled();
            const click = buttonActions.get("Sign in and set up deletion subscriptions");
            expect(click).toBeDefined();
            const pending = click?.();
            await click?.();
            await buttonActions.get("Connect to Workfront")?.();
            await buttonActions.get("Sign in to registered instance")?.();
            await buttonActions.get("Sign in and check administrator setup")?.();
            expect(provision).toHaveBeenCalledExactlyOnceWith(oauth, "customer.my.workfront.adobe.com");
            expect(connect).not.toHaveBeenCalled();
            expect(preflight).not.toHaveBeenCalled();
            expect(remember).not.toHaveBeenCalled();
            expect(onConnect).not.toHaveBeenCalled();
            fail?.(new Error("Synthetic unknown provisioning outcome"));
            await pending;
        } finally {
            vi.restoreAllMocks();
        }
    });
    it("shows actual delivery independently per subscription, never as overall submission readiness", () => {
        const report: tenantSetup.TenantSubscriptionReport = { requestId: "subscriptions", data: {
            serviceMode: "multiTenant", workfrontHost: "customer.my.workfront.adobe.com",
            imsOrgId: "000000000000000000000002@AdobeOrg", registrationStatus: "registered", submissionAllowed: false,
            subscriptions: [
                { objCode: "DOCU", eventType: "DELETE", registrationStatus: "registered", checkedAt: 1700000000000,
                    deliveryStatus: "observed", firstObservedAt: 1700000000000 },
                { objCode: "DOCV", eventType: "DELETE", registrationStatus: "registered", checkedAt: 1700000000000,
                    deliveryStatus: "unverified", firstObservedAt: null }
            ]
        } };
        const html = renderToStaticMarkup(<TenantSubscriptionResults report={report} />);
        expect(html).toContain("Deletion subscriptions registered");
        expect(html).toContain("A real notification was received at 2023-11-14T22:13:20.000Z");
        expect(html).toContain("Delivery unverified; no real notification has been received");
        expect(html).toContain("not an ongoing health guarantee");
        expect(html).toContain("Sign in above to open the submission panel");
        expect(html).not.toContain("Delivery verified");
    });
    it("shows a stage-specific discovery error and safe request reference, never an organization picker or success", () => {
        const requestId = "550e8400-e29b-41d4-a716-446655440000";
        const html = renderToStaticMarkup(<TenantSetupFailure error={new IntegrationError(
            "Adobe IMS organization discovery returned HTTP 400 (invalid_scope).",
            "IMS_ORGANIZATIONS_FORBIDDEN", false, requestId
        )} />);
        expect(html).toContain('role="alert"');
        expect(html).toContain("organization discovery returned HTTP 400");
        expect(html).toContain("IMS_ORGANIZATIONS_FORBIDDEN");
        expect(html).toContain(requestId);
        expect(html).not.toContain("<select");
        expect(html).not.toContain("Verified");
        const invalid = renderToStaticMarkup(<TenantSetupFailure error={new IntegrationError(
            "Discovery failed.", "invalid private code", false, "private-token.value"
        )} />);
        expect(invalid).not.toContain("invalid private code");
        expect(invalid).not.toContain("private-token.value");
    });
    it("labels successful checks as read-only verification, not activated submission or verified delivery", () => {
        const html = renderToStaticMarkup(<TenantSetupResults report={{
            requestId: "setup-request", data: {
                verificationOnly: true, serviceMode: "multiTenant",
                organizationId: "000000000000000000000002@AdobeOrg", workfrontHost: "customer.my.workfront.com",
                customerId: "a".repeat(32), workfrontAccess: "verified", administratorAccess: "verified", customerBinding: "verified",
                connectionActivated: false, submissionAllowed: false, deliveryStatus: "unverified"
            }
        }} />);
        expect(html).toContain("Workfront system administrator: <strong>Verified</strong>");
        expect(html).toContain("Authenticated Workfront customer access: <strong>Verified</strong>");
        expect(html).not.toContain("Selected organization membership");
        expect(html).toContain("customer-to-organization binding: <strong>Verified</strong>");
        expect(html).toContain("not an activated connection");
        expect(html).toContain("Submissions remain disabled");
        expect(html).toContain("delivery remains unverified");
        expect(html).toContain("setup-request");
    });
    it("locks normal sign-in and diagnostics during discovery without connecting or touching remembered sessions", async () => {
        let finish: ((report: tenantSetup.TenantSetupReport) => void) | undefined;
        const discovery = vi.spyOn(tenantSetup, "beginTenantSetup").mockReturnValue(
            new Promise(resolve => { finish = resolve; }));
        const diagnostic = vi.spyOn(diagnostics, "runSignInDiagnostic").mockRejectedValue(new Error("Unexpected diagnostic"));
        const remember = vi.spyOn(sessions, "startRememberedSession").mockRejectedValue(new Error("Unexpected session"));
        const disconnect = vi.spyOn(sessions, "disconnectRememberedSession").mockResolvedValue();
        const onConnect = vi.fn();
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        try {
            vi.spyOn(tenantSetup, "workfrontHostFromSubdomain").mockReturnValue("customer.my.workfront.adobe.com");
            buttonActions.clear();
            const html = renderToStaticMarkup(<MultiTenantConnection sdk={{ app: { oauth } } as AddOnSDKAPI} onConnect={onConnect} />);
            expect(html).toContain('id="tenant-workfront-host"');
            expect(html).toContain("Enter your customer subdomain for Workfront.");
            expect(html).toContain('placeholder="company"');
            expect(html).toContain('id="tenant-workfront-suffix">.my.workfront.adobe.com</span>');
            expect(html).toContain("Example: company.my.workfront.adobe.com");
            expect(html).toContain('aria-describedby="tenant-workfront-help tenant-workfront-example tenant-workfront-suffix"');
            expect(html.indexOf('id="tenant-workfront-host"')).toBeLessThan(html.indexOf("<details"));
            expect(html.indexOf("Sign in to registered instance")).toBeLessThan(html.indexOf("<details"));
            expect(html).not.toContain("experimental");
            expect(html).not.toContain("Check panel-only sign-in");
            expect(html).not.toContain('id="tenant-organization"');
            const discoverClick = buttonActions.get("Sign in and check administrator setup");
            expect(discoverClick).toBeDefined();
            const pending = discoverClick?.();
            await discoverClick?.();
            await buttonActions.get("Connect to Workfront")?.();
            await buttonActions.get("Check panel-only sign-in")?.();
            expect(discovery).toHaveBeenCalledExactlyOnceWith(oauth, "customer.my.workfront.adobe.com");
            expect(remember).not.toHaveBeenCalled();
            expect(disconnect).not.toHaveBeenCalled();
            expect(diagnostic).not.toHaveBeenCalled();
            expect(onConnect).not.toHaveBeenCalled();
            finish?.({
                requestId: "setup-request", data: {
                    verificationOnly: true, serviceMode: "multiTenant",
                    organizationId: "000000000000000000000002@AdobeOrg", customerId: "a".repeat(32),
                    workfrontHost: "customer.my.workfront.com", workfrontAccess: "verified",
                    administratorAccess: "verified", customerBinding: "verified",
                    connectionActivated: false, submissionAllowed: false, deliveryStatus: "unverified"
                }
            });
            await pending;
            expect(onConnect).not.toHaveBeenCalled();
        } finally {
            vi.restoreAllMocks();
        }
    });
});

describe("sign-in diagnostic results", () => {
    const report: SignInDiagnosticReport = {
        requestId: "diagnostic-request",
        data: {
            diagnosticOnly: true, serviceMode: "multiTenant", organizationScope: "tenantMembership",
            adobeIdentity: { status: "verified", code: "ADOBE_IDENTITY_VERIFIED", message: "Individual identity verified." },
            organizationAccess: { status: "unverified", code: "TENANT_SERVICES_UNAVAILABLE", message: "Membership provider unavailable." },
            workfrontAccess: { status: "notChecked", code: "CHECK_NOT_ATTEMPTED", message: "No Workfront request was made." }
        }
    };
    it("separates successful OAuth from unverified membership and unattempted Workfront access", () => {
        const html = renderToStaticMarkup(<SignInDiagnosticResults report={report} />);
        expect(html).toContain("Adobe individual identity: <strong>Verified</strong>");
        expect(html).toContain("Selected organization membership: <strong>Unverified</strong>");
        expect(html).toContain("Workfront project access: <strong>Not checked</strong>");
        expect(html).toContain("did not connect the panel or save a session");
        expect(html).toContain("not remembered Web App sign-in");
        expect(html).toContain("diagnostic-request");
        expect(html).not.toContain("Checked Workfront instance:");
    });
    it("labels the legacy backend scope accurately and explicitly alerts on failed Workfront access", () => {
        const html = renderToStaticMarkup(<SignInDiagnosticResults report={{
            ...report, data: {
                ...report.data, serviceMode: "singleTenant", organizationScope: "configuredBackend",
                organizationAccess: { status: "verified", code: "CONFIGURED_BACKEND_AUTHORIZED", message: "Configured backend authorized." },
                workfrontAccess: { status: "failed", code: "WORKFRONT_PERMISSION_DENIED", message: "Workfront read denied." },
                workfrontHost: "configured.my.workfront.adobe.com"
            }
        }} />);
        expect(html).toContain("Configured backend authorization: <strong>Verified</strong>");
        expect(html).not.toContain("Selected organization membership:");
        expect(html).toContain('<dd role="alert">Workfront read denied.');
        expect(html).toContain("Checked Workfront instance: configured.my.workfront.adobe.com");
    });
    it("checking sign-in never connects or touches remembered sessions, and locks competing clicks until it finishes", async () => {
        let finish: ((report: SignInDiagnosticReport) => void) | undefined;
        const pendingReport = new Promise<SignInDiagnosticReport>(resolve => { finish = resolve; });
        const check = vi.spyOn(diagnostics, "runSignInDiagnostic").mockReturnValue(pendingReport);
        const connect = vi.spyOn(authentication, "connectToWorkfront").mockRejectedValue(new Error("Unexpected connection"));
        const remember = vi.spyOn(sessions, "startRememberedSession").mockRejectedValue(new Error("Unexpected session"));
        const disconnect = vi.spyOn(sessions, "disconnectRememberedSession").mockResolvedValue();
        const onConnect = vi.fn();
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        try {
            buttonActions.clear();
            renderToStaticMarkup(<ConnectionSettings sdk={{ app: { oauth } } as AddOnSDKAPI} onConnect={onConnect} />);
            const checkClick = buttonActions.get("Check panel-only sign-in");
            const connectClick = buttonActions.get("Connect to Workfront");
            expect(checkClick).toBeDefined();
            expect(connectClick).toBeDefined();
            const pending = checkClick?.();
            await checkClick?.();
            await connectClick?.();
            expect(check).toHaveBeenCalledExactlyOnceWith(oauth);
            expect(connect).not.toHaveBeenCalled();
            expect(remember).not.toHaveBeenCalled();
            expect(disconnect).not.toHaveBeenCalled();
            expect(onConnect).not.toHaveBeenCalled();
            finish?.(report);
            await pending;
            expect(onConnect).not.toHaveBeenCalled();
        } finally {
            vi.restoreAllMocks();
        }
    });
});

vi.mock("https://express.adobe.com/static/add-on-sdk/sdk.js", () => ({
    AppEvent: { documentIdAvailable: "documentIdAvailable" },
    RuntimeType: { documentSandbox: "documentSandbox" }
}));

vi.mock("@swc-react/button", () => ({
    Button: ({ children, onClick, variant, ...props }: React.PropsWithChildren<{
        onClick?: () => void; variant?: string; type?: "button";
    }>) => {
        if (onClick) {
            const label = React.Children.toArray(children).filter(child => typeof child === "string").join("");
            buttonActions.set(label, onClick);
        }
        return <button {...props} onClick={onClick}>{children}</button>;
    }
}));
vi.mock("@swc-react/progress-circle", () => ({
    ProgressCircle: ({ indeterminate, ...props }: { indeterminate?: boolean; size?: string; label?: string }) =>
        React.createElement("sp-progress-circle", { ...props, indeterminate: indeterminate ? "" : undefined })
}));

const item: SubmissionItem = {
    submissionId: "submission-private-id",
    fileName: "Campaign.mp4",
    phase: "submitted",
    document: { ID: "document-id", currentVersionID: "version-id", name: "Campaign.mp4" },
    upload: {
        submissionId: "submission-private-id", transferId: "transfer-private-id",
        uploadId: "upload-private-id", jobId: "job-private-id"
    },
    requestId: "request-private-id",
    approval: {
        submissionId: "submission-private-id", documentVersionId: "version-id",
        approvalGuid: "approval-private-id", templateId: "template-id", status: "in review",
        isEsmAsset: true, frameSyncStatus: true
    }
};

function render(value: SubmissionItem, busy = false) {
    return renderToStaticMarkup(<SubmissionResults items={[value]} busy={busy}
        projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com" onNewSubmission={() => {}} />);
}

describe("submission results", () => {
    it("keeps approval pending until all uploads are attached, then advances without restarting upload progress", () => {
        const attached: SubmissionItem = { ...item, phase: "attached", approval: undefined };
        const props = { projectName: "Project", workfrontHost: "example.my.workfront.adobe.com", onNewSubmission: () => {} };
        const uploading = renderToStaticMarkup(<SubmissionResults {...props} busy items={[
            attached, { ...attached, submissionId: "second", phase: "uploading", document: undefined }
        ]} />);
        expect(uploading).toContain('data-step="upload" data-state="active"');
        expect(uploading).toContain('data-step="approval" data-state="pending"');
        const approving = renderToStaticMarkup(<SubmissionResults {...props} busy items={[
            { ...attached, phase: "requesting" }, { ...attached, submissionId: "second" }
        ]} />);
        expect(approving).toContain('data-step="upload" data-state="complete"');
        expect(approving).toContain('data-step="approval" data-state="active"');
        expect(approving.match(/class="submission-file-row complete"/g)).toHaveLength(2);
    });

    it("offers one continuation for safe attached files but blocks it if any upload or approval is uncertain", () => {
        const attached: SubmissionItem = { ...item, phase: "attached", approval: undefined };
        const props = { projectName: "Project", workfrontHost: "example.my.workfront.adobe.com",
            onNewSubmission: () => {}, onContinueApproval: () => {}, busy: false };
        const timeout: SubmissionItem = { ...attached, submissionId: "timeout", phase: "failed",
            failedPhase: "waiting", failureCode: "FRAME_SYNC_NOT_READY" };
        expect(renderToStaticMarkup(<SubmissionResults {...props} items={[timeout, attached]} />))
            .toContain(">Continue approval</button>");
        for (const blocker of [
            { ...attached, submissionId: "pending", phase: "pending" as const, document: undefined },
            { ...attached, submissionId: "unknown", phase: "unknown" as const, failedPhase: "requesting" as const }
        ]) {
            expect(renderToStaticMarkup(<SubmissionResults {...props} items={[attached, blocker]} />))
                .not.toContain(">Continue approval</button>");
        }
    });

    it("shows loading feedback while waiting to begin uploads or finish saving submission details", () => {
        const props = { workfrontHost: "example.my.workfront.adobe.com", projectName: "Project", onNewSubmission: () => {} };
        const preparing = renderToStaticMarkup(<SubmissionResults {...props} items={[]} busy />);
        expect(preparing).toContain("Preparing submission...");
        expect(preparing.match(/<sp-progress-circle/g)).toHaveLength(1);
        const saving = renderToStaticMarkup(<SubmissionResults {...props} items={[item]} busy />);
        expect(saving).toContain("Saving submission details...");
        expect(saving.match(/<sp-progress-circle/g)).toHaveLength(1);
        expect(render(item)).not.toContain("Saving submission details...");
    });

    it("renders three files in one card with one completed checklist and no repeated workflow steps", () => {
        const items = [1, 2, 3].map(index => ({ ...item, submissionId: `submission-${index}`, fileName: `Page-${index}.png` }));
        const html = renderToStaticMarkup(<SubmissionResults items={items} busy={false}
            projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com" onNewSubmission={() => {}} />);
        expect(html.match(/class="result-card"/g)).toHaveLength(1);
        expect(html.match(/aria-label="Submission steps"/g)).toHaveLength(1);
        expect(html.match(/class="submission-file-row complete"/g)).toHaveLength(3);
        expect(html.match(/data-state="complete"/g)).toHaveLength(4);
        for (const value of items) expect(html.split(value.fileName)).toHaveLength(2);
        expect(html).toContain("3 of 3 approvals created");
        expect(html).not.toContain('data-step="frame"');
    });

    it("keeps grouped progress active after one file fails without claiming group success", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[
            { ...item, submissionId: "failed", fileName: "Failed.png", phase: "failed", failedPhase: "uploading",
                document: undefined, approval: undefined, message: "Transfer rejected" },
            { ...item, submissionId: "uploading", fileName: "Uploading.png", phase: "uploading", document: undefined, approval: undefined },
            { ...item, submissionId: "pending", fileName: "Pending.png", phase: "pending", document: undefined, approval: undefined }
        ]} busy projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com" onNewSubmission={() => {}} />);
        expect(html.match(/class="result-card"/g)).toHaveLength(1);
        expect(html).toContain('data-step="upload" data-state="active"');
        expect(html).toContain('data-step="approval" data-state="pending"');
        expect(html.match(/<sp-progress-circle/g)).toHaveLength(1);
        expect(html).toContain("Transfer rejected");
        expect(html).toContain("0 of 3 approvals created");
        expect(html).not.toContain("Sent for approval");
    });

    it("does not mark a group complete or offer unsafe continuation when one approval outcome is unknown", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[
            { ...item, submissionId: "complete", fileName: "Complete.png" },
            { ...item, submissionId: "uncertain", fileName: "Uncertain.png", phase: "unknown", failedPhase: "requesting",
                approval: undefined, failureCode: "APPROVAL_OUTCOME_UNKNOWN", message: "Approval outcome unknown." }
        ]} busy={false} projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com"
            onNewSubmission={() => {}} onContinueApproval={() => {}} />);
        expect(html).toContain('data-step="upload" data-state="complete"');
        expect(html).toContain('data-step="approval" data-state="unknown"');
        expect(html).toContain("1 of 2 approvals created");
        expect(html).toContain("Approval outcome unknown.");
        expect(html).not.toContain("Sent for approval");
        expect(html).not.toContain(">Continue approval</button>");
    });

    it("offers one group recall only when every file is known and every pending requester is authorized", () => {
        const contexts = [1, 2, 3].map(index => ({
            documentId: `document-${index}`, documentVersionId: `version-${index}`, projectId: "project",
            name: `Page-${index}.png`, version: "1", approvalExists: true, approvalGuid: `approval-${index}`,
            pending: true, canRecall: true, canAddVersion: false
        }));
        const group = {
            id: "group", sourceDocumentId: "source", projectId: "project", projectName: "Project",
            format: "png" as const, scope: "entireDocument" as const, pageCount: 3, revision: 1,
            files: contexts.map(context => ({
                artifactId: context.documentId, documentId: context.documentId, documentVersionId: context.documentVersionId,
                fileName: context.name, templateId: "template", submissionId: context.documentId
            }))
        };
        const props = { group, busy: false, onRecall: () => {} };
        const html = renderToStaticMarkup(<GroupRecallActions {...props} contexts={contexts} />);
        expect(html.match(/>Recall all approvals<\/button>/g)).toHaveLength(1);
        expect(html).not.toContain(">Recall Approval</button>");
        const unauthorized = [contexts[0], { ...contexts[1]!, canRecall: false }, contexts[2]];
        expect(renderToStaticMarkup(<GroupRecallActions {...props} contexts={unauthorized} />)).not.toContain("<button");
        expect(renderToStaticMarkup(<GroupRecallActions {...props} contexts={[contexts[0], undefined, contexts[2]]} />)).not.toContain("<button");
    });

    it("hides manual credentials by default and reveals them only in developer mode", () => {
        const props = { sdk: { app: { oauth: { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() } } } as AddOnSDKAPI, onConnect: vi.fn() };
        const normal = renderToStaticMarkup(<ConnectionSettings {...props} />);
        expect(normal).toContain(">Check panel-only sign-in</button>");
        expect(normal).toContain(">Connect to Workfront</button>");
        expect(normal).not.toContain("Developer connection");
        expect(normal).not.toContain("Workfront access token");
        expect(normal).not.toContain("proxy action URL");
        const developer = renderToStaticMarkup(<ConnectionSettings {...props} developerMode />);
        expect(developer).toContain(">Connect to Workfront</button>");
        expect(developer).toContain("<summary>Developer connection</summary>");
        expect(developer).toContain("Workfront access token");
        expect(developer).toContain("Workfront proxy action URL");
        expect(developer).toContain("Approval proxy action URL");
    });

    it("does not reveal manual credentials when developer tools are disabled in the build", async () => {
        vi.stubGlobal("__ADDON_DEVTOOLS__", false);
        vi.resetModules();
        try {
            const HardenedSettings = (await import("../src/components/ConnectionSettings")).default;
            const html = renderToStaticMarkup(<HardenedSettings sdk={{ app: { oauth: { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() } } } as AddOnSDKAPI}
                onConnect={vi.fn()} developerMode />);
            expect(html).toContain(">Connect to Workfront</button>");
            expect(html).not.toContain("Developer connection");
            expect(html).toContain(">Check panel-only sign-in</button>");
            expect(html).not.toContain("Workfront access token");
            expect(html).not.toContain("Workfront proxy action URL");
            expect(html).not.toContain("Approval proxy action URL");
        } finally {
            vi.unstubAllGlobals();
            vi.resetModules();
        }
    });

    it("offers a home action after a version update without implying another upload", () => {
        const props = {
            items: [item], workfrontHost: "example.my.workfront.adobe.com",
            projectName: "Campaign project", onBackToHome: () => {}
        };
        const html = renderToStaticMarkup(<SubmissionResults {...props} busy={false} />);
        expect(html).toContain(">Back to home</button>");
        expect(html).toContain("View the current version and approval status, or start a new review in another project.");
        expect(html).not.toContain("New submission");
        expect(html).not.toContain("Each submission creates new files");
        expect(renderToStaticMarkup(<SubmissionResults {...props} busy />)).not.toContain("Back to home");
    });

    it.each(["Bearer", "sessionID"] as const)("hides version controls without submission history for a %s connection", workfrontTokenType => {
        const html = renderToStaticMarkup(<SubmissionVersions sdk={{} as AddOnSDKAPI} settings={{
            workfrontHost: "example.my.workfront.adobe.com",
            workfrontProxyUrl: "https://example.adobeioruntime.net/workfront-proxy",
            proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType,
            invocationToken: "synthetic-invocation-token", imsOrgId: "synthetic@AdobeOrg"
        }} revision={0} onOpen={() => {}} onChanged={() => {}} />);
        expect(html).toBe("");
    });

    it("renders recall only for a pending approval whose requester was verified by the backend", () => {
        const context = {
            documentId: "document", documentVersionId: "version", name: "Campaign.png", projectId: "project",
            version: "2", approvalExists: true, approvalGuid: "approval", status: "in review",
            pending: true, canRecall: true, canAddVersion: false,
            blockedReason: "The current approval requester must recall approval before another version can be uploaded."
        };
        const html = renderToStaticMarkup(<VersionActions context={context} busy={false} onRecall={() => {}} />);
        expect(html).toContain("<strong>Workfront Version:</strong> 2<br/>");
        expect(html).toContain("<strong>Approval Status:</strong> in review");
        expect(html).toContain(`<p class="hint error">${context.blockedReason}</p>`);
        expect(html).toContain("Recall Approval");
        const otherUser = renderToStaticMarkup(<VersionActions context={{ ...context, canRecall: false }} busy={false} onRecall={() => {}} />);
        expect(otherUser).toContain("in review");
        expect(otherUser).not.toContain("Recall Approval");
        expect(renderToStaticMarkup(<VersionActions context={{ ...context, pending: false }} busy={false} onRecall={() => {}} />)).not.toContain("Recall Approval");
    });

    it("shows page-membership messaging only for multi-page updates and never promises document deletion", () => {
        expect(renderToStaticMarkup(<MultiPageNotice multiPage={false} />)).toBe("");
        const notice = renderToStaticMarkup(<MultiPageNotice multiPage />);
        expect(notice).toContain("Removed pages");
        expect(notice).toContain("will be kept");
        expect(notice).not.toContain("will be deleted");
        const aggregate = renderToStaticMarkup(<MultiPageNotice multiPage aggregate />);
        expect(aggregate).toContain("Earlier Workfront versions remain available");
        expect(aggregate).not.toContain("create new Workfront documents");
    });
    it.each(["DOCUMENT_VERSION_NOT_FOUND", "WORKFRONT_NOT_FOUND", "HTTP_404", "UPSTREAM_PERMISSION_DENIED",
        "WORKFRONT_PERMISSION_DENIED", "HTTP_403", "TENANT_DOCUMENT_NOT_TRACKED"])(
        "presents %s as friendly permission guidance rather than internal operations or a deletion claim", code => {
        const status = submissionLookupError(new IntegrationError("Version operations require your own confirmed add-on attachment.", code));
        expect(status.text).toBe("This file has been exported to Workfront, but you don't have permission to access it. Please contact a system administrator for help with permissions.");
        expect(status.error).toBeUndefined();
        const html = renderToStaticMarkup(<DocumentLookupMessage status={status} />);
        expect(html).toContain('role="status"');
        expect(html).not.toContain('class="error"');
        expect(html).not.toContain("Version operations");
        expect(html).not.toContain("deleted");
    });
    it("still surfaces actual service failures instead of mislabeling them as permissions", () => {
        expect(submissionLookupError(new Error("Service unavailable"))).toEqual({ text: "Service unavailable", error: true });
        const html = renderToStaticMarkup(<DocumentLookupMessage status={submissionLookupError(new IntegrationError("Connection failed", "NETWORK_ERROR"))} />);
        expect(html).toContain('role="alert"');
        expect(html).toContain("Connection failed");
    });

    it("shows a concise success receipt and document link without internal identifiers or failure warnings", () => {
        const html = render(item);
        expect(html).toContain("Sent for approval");
        expect(html).toContain("Campaign.mp4");
        expect(html).toContain("Campaign project");
        expect(html).toContain("Approval status: in review");
        expect(html).toContain("https://example.my.workfront.adobe.com/document/document-id/overview");
        expect(html).not.toContain("private-id");
        expect(html).not.toContain("Technical details");
        expect(html).not.toContain("avoid duplicates");
        expect(html).not.toContain("sp-progress-circle");
    });

    it("shows the retained project when the form mounts again after a submission", () => {
        const client = new WorkfrontClient({
            workfrontHost: "example.my.workfront.adobe.com",
            workfrontProxyUrl: "https://example.adobeioruntime.net/workfront-proxy",
            proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType: "Bearer",
            invocationToken: "synthetic-invocation-token", imsOrgId: "synthetic@AdobeOrg"
        });
        const html = renderToStaticMarkup(<ProjectSearch client={client} value={{ ID: "project-id", name: "Campaign project" }}
            disabled={false} onChange={() => {}} />);
        expect(html).toContain('value="Campaign project"');
        expect(html).not.toContain("project-id");
    });

    it("keeps failure diagnostics in a closed disclosure and warns about uncertain writes", () => {
        const html = render({ ...item, phase: "unknown", approval: undefined, message: "Approval could not be confirmed." });
        expect(html).toContain("Confirmation needed");
        expect(html).toContain('role="alert"');
        expect(html).toContain("Document attached.");
        expect(html).toContain("avoid duplicates");
        expect(html).toMatch(/<details class="technical-details"><summary>Technical details/);
        expect(html).not.toContain("<details open");
        for (const id of ["submission", "transfer", "upload", "job", "request"]) {
            expect(html).toContain(`${id}-private-id`);
        }
        expect(html).not.toContain("Sent for approval");
        expect(html).not.toContain("sp-progress-circle");
    });

    it("does not offer another submission while an upload is in progress", () => {
        const html = render({ ...item, phase: "uploading", document: undefined, approval: undefined }, true);
        expect(html).toContain("Uploading to Workfront");
        expect(html).toContain("Keep this panel open");
        expect(html).toContain('<sp-progress-circle');
        expect(html).toContain('indeterminate=""');
        expect(html).toContain('label="Upload to Workfront in progress"');
        expect(html).not.toContain("New submission");
        expect(html).not.toContain("private-id");
    });

    it("shows export preparation without a mandatory Frame.io step and with exactly one active spinner", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[]} busy preparation="exporting"
            workfrontHost="example.my.workfront.adobe.com" projectName="Campaign project" onNewSubmission={() => {}} />);
        expect(html).toContain('data-step="validation" data-state="complete"');
        expect(html).toContain('data-step="export" data-state="active"');
        for (const step of ["upload", "approval"]) {
            expect(html).toContain(`data-step="${step}" data-state="pending"`);
        }
        expect(html.match(/<sp-progress-circle/g)).toHaveLength(1);
        expect(html).not.toContain('data-step="frame"');
        expect(html).not.toContain("Sent for approval");
        expect(html).not.toContain("New submission");
    });

    it("keeps the existing upload link in its completed step and stops at Frame.io without checking off approval", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[{
            ...item, phase: "failed", failedPhase: "waiting", failureCode: "FRAME_SYNC_NOT_READY",
            frameSyncStatus: null, approval: undefined, message: "Frame.io readiness is not confirmed."
        }]} busy={false} workfrontHost="example.my.workfront.adobe.com" projectName="Campaign project"
            onNewSubmission={() => {}} onContinueApproval={() => {}} />);
        expect(html).toContain('data-step="upload" data-state="complete"');
        expect(html).toContain('data-step="frame" data-state="failed"');
        expect(html).toContain('data-step="approval" data-state="pending"');
        expect(html.match(/View in Workfront/g)).toHaveLength(1);
        expect(html).toContain("Continue approval");
        expect(html).toContain("Not reported (null)");
        expect(html).not.toContain("sp-progress-circle");
    });

    it("does not offer continuation for an uncertain approval write and shows every step complete only on success", () => {
        const uncertain = renderToStaticMarkup(<SubmissionResults items={[{
            ...item, phase: "unknown", failedPhase: "requesting", failureCode: "APPROVAL_OUTCOME_UNKNOWN", approval: undefined
        }]} busy={false} workfrontHost="example.my.workfront.adobe.com" projectName="Campaign project"
            onNewSubmission={() => {}} onContinueApproval={() => {}} />);
        expect(uncertain).toContain('data-step="approval" data-state="unknown"');
        expect(uncertain).not.toContain(">Continue approval<");
        const success = render(item);
        expect(success.match(/data-state="complete"/g)).toHaveLength(4);
        expect(success).not.toContain('data-step="frame"');
        expect(success).not.toContain('data-state="active"');
    });

    it("shows a Frame.io wait only when Workfront required it, with exactly one spinner", () => {
        const waiting = render({ ...item, phase: "waiting", frameWaitRequired: true, approval: undefined }, true);
        expect(waiting).toContain('data-step="frame" data-state="active"');
        expect(waiting).toContain('data-step="approval" data-state="pending"');
        expect(waiting.match(/<sp-progress-circle/g)).toHaveLength(1);
        const resumed = render({ ...item, phase: "requesting", frameWaitRequired: true, approval: undefined }, true);
        expect(resumed).toContain('data-step="frame" data-state="complete"');
        expect(resumed).toContain('data-step="approval" data-state="active"');
        expect(resumed.match(/<sp-progress-circle/g)).toHaveLength(1);
        const complete = render({ ...item, frameWaitRequired: true });
        expect(complete).toContain("Sent for approval");
        expect(complete.match(/data-state="complete"/g)).toHaveLength(4);
        expect(complete).not.toContain('data-step="frame"');
    });
});
