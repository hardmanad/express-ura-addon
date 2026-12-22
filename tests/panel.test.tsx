import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import type { SubmissionItem } from "../src/workflows/submit";
import { WorkfrontClient } from "../src/services/workfront";
import { VersioningClient } from "../src/services/versioning";
import { ApprovalProxyClient } from "../src/services/approval-proxy";
import { DocumentReceipts, VersionGroups } from "../src/services/receipts";
import ProjectSearch from "../src/components/ProjectSearch";
import SubmissionResults from "../src/components/SubmissionResults";
import { submissionLookupError, DocumentDeletionConsent, DocumentLookupMessage } from "../src/components/DocumentDeletion";
import { IntegrationError } from "../src/services/http";
import SubmissionVersions, { DocumentCards, GroupRecallActions, MultiPageNotice, VersionActions } from "../src/components/SubmissionVersions";
import { collectDocumentLinks } from "../src/workflows/document-links";
import type { SubmissionGroup, GroupReference } from "../src/contracts/versioning";
import ReconnectPreviousSubmissions from "../src/components/ReconnectPreviousSubmissions";
import { recoveryBundles } from "../src/workflows/reconnect";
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
import OrganizationDisabled from "../src/components/OrganizationDisabled";
import * as organizationDeletion from "../src/services/organization-deletion";
import type { OrganizationDeletionContext } from "../src/contracts/organization-deletion";
import FixedInstallationManagement from "../src/components/FixedInstallationManagement";
import * as fixedInstallation from "../src/services/fixed-installation";

const buttonActions = vi.hoisted(() => new Map<string, () => void | Promise<void>>());
const startupEffects = vi.hoisted(() => ({ current: undefined as React.EffectCallback[] | undefined }));
const initialConnection = vi.hoisted(() => ({ current: undefined as import("../src/config").ConnectionSettings | undefined }));
const initialDisabled = vi.hoisted(() => ({ host: undefined as string | undefined, calls: 0 }));
// Preserve state and refs between server-rendered interaction snapshots.
const versionPanelState = vi.hoisted(() => ({
    current: undefined as { values: Map<number, unknown>; index: number } | undefined
}));

vi.mock("react", async importOriginal => {
    const actual = await importOriginal<typeof import("react")>();
    return { ...actual, useState: <S,>(initial?: S | (() => S)) => {
        if (versionPanelState.current) {
            const state = versionPanelState.current;
            const index = state.index++;
            if (!state.values.has(index)) state.values.set(index,
                typeof initial === "function" ? (initial as () => S)() : initial);
            return [state.values.get(index) as S, (next: S | ((previous: S) => S)) => {
                state.values.set(index, typeof next === "function"
                    ? (next as (previous: S) => S)(state.values.get(index) as S) : next);
            }];
        }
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
    }, useRef: <T,>(initial: T) => {
        if (!versionPanelState.current) return actual.useRef(initial);
        const state = versionPanelState.current;
        const index = state.index++;
        if (!state.values.has(index)) state.values.set(index, { current: initial });
        return state.values.get(index) as React.MutableRefObject<T>;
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
    it("checks and confirms fixed cleanup explicitly, then continues the same job without repeating an uncertain start", async () => {
        const jobId = crypto.randomUUID();
        const idle: fixedInstallation.FixedCleanup = {
            serviceMode: "singleTenant", workfrontHost: defaultDeployment.workfrontHost,
            imsOrgId: defaultDeployment.imsOrgId, jobId: null, phase: "idle", blockers: [], subscriptionsRemoved: false
        };
        const removing: fixedInstallation.FixedCleanup = {
            ...idle, jobId, phase: "removing", blockers: ["SUBSCRIPTION_OUTCOME_UNKNOWN"]
        };
        const manage = vi.spyOn(fixedInstallation, "manageFixedCleanup").mockResolvedValueOnce(idle)
            .mockRejectedValueOnce(new IntegrationError("Response lost.", "NETWORK_ERROR", true))
            .mockResolvedValueOnce(removing)
            .mockResolvedValueOnce({ ...removing, phase: "completed", blockers: [], subscriptionsRemoved: true });
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        const blocked = vi.fn();
        const props = { sdk: { app: { oauth } } as AddOnSDKAPI, disabled: false,
            onBusyChange: vi.fn(), onActivityBlocked: blocked };
        const state = { values: new Map<number, unknown>(), index: 0 };
        const render = () => {
            state.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<FixedInstallationManagement {...props} />);
        };
        try {
            versionPanelState.current = state;
            expect(render()).toContain("does not delete Workfront documents");
            expect(manage).not.toHaveBeenCalled();
            await buttonActions.get("Sign in and check cleanup")?.();
            render();
            await buttonActions.get("Prepare uninstall")?.();
            expect(render()).toContain("Keep the App Builder project");
            await buttonActions.get("Sign in and remove managed subscriptions")?.();
            expect(render()).toContain("Removal could not be confirmed");
            await buttonActions.get("Sign in and remove managed subscriptions")?.();
            expect(manage).toHaveBeenCalledTimes(2);
            await buttonActions.get("Sign in and check cleanup")?.();
            render();
            await buttonActions.get("Sign in and continue cleanup")?.();
            expect(render()).toContain("Managed subscription removal is confirmed");
            expect(manage.mock.calls[1]).toEqual([oauth, {
                operation: "startFixedCleanup", idempotencyKey: expect.stringMatching(/^[a-f0-9-]{36}$/)
            }]);
            expect(manage.mock.calls[3]).toEqual([oauth, { operation: "continueFixedCleanup", jobId }]);
            expect(blocked).toHaveBeenCalled();
        } finally {
            versionPanelState.current = undefined;
            vi.restoreAllMocks();
        }
    });

    it("does not mount submission history or request Workfront access before fixed setup/sign-in", async () => {
        const effects: React.EffectCallback[] = [];
        let cleanup: ReturnType<React.EffectCallback>;
        try {
            vi.stubGlobal("__ADDON_DEPLOYMENT__", { ...defaultDeployment, serviceMode: "singleTenant" });
            vi.resetModules();
            const selected = await import("../src/services/session");
            const restore = vi.spyOn(selected, "restoreRememberedFixedSession").mockResolvedValue(null);
            const legacy = vi.spyOn(selected, "restoreRememberedSession");
            const fetch = vi.fn();
            vi.stubGlobal("fetch", fetch);
            startupEffects.current = effects;
            const { default: App } = await import("../src/components/App");
            const storage = {};
            const html = renderToStaticMarkup(<App addOnUISdk={{
                app: { ui: { theme: "light" }, oauth: { authorize: vi.fn() } }, instance: { clientStorage: storage }
            } as AddOnSDKAPI} />);
            expect(html).not.toContain("Documents");
            expect(html).not.toContain("Reconnect");
            cleanup = effects[0]!();
            await vi.waitFor(() => expect(restore).toHaveBeenCalledExactlyOnceWith(storage));
            expect(legacy).not.toHaveBeenCalled();
            expect(fetch).not.toHaveBeenCalled();
        } finally {
            if (typeof cleanup === "function") cleanup();
            startupEffects.current = undefined;
            vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules();
        }
    });

    it("requires explicit fixed administrator setup and locks it against competing sign-ins", async () => {
        let fail: ((error: Error) => void) | undefined;
        const signIn = vi.spyOn(sessions, "startRememberedFixedSession").mockReturnValue(
            new Promise((resolve, reject) => { fail = reject; }));
        const onConnect = vi.fn();
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        const storage = {};
        try {
            buttonActions.clear();
            const html = renderToStaticMarkup(<ConnectionSettings sdk={{
                app: { oauth }, instance: { clientStorage: storage }
            } as AddOnSDKAPI} onConnect={onConnect} developerMode />);
            expect(html).toContain("Workfront system administrator must initialize");
            expect(html).not.toContain('id="tenant-workfront-host"');
            const pending = buttonActions.get("Sign in and set up installation")?.();
            await buttonActions.get("Sign in to Workfront")?.();
            expect(signIn).toHaveBeenCalledExactlyOnceWith(oauth, storage, { setupInstallation: true });
            fail?.(new IntegrationError("Administrator required.", "WORKFRONT_ADMIN_REQUIRED"));
            await pending;
            expect(onConnect).not.toHaveBeenCalled();
        } finally { vi.restoreAllMocks(); }
    });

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
                    expect(html).toContain("Sign in to registered instance");
                    expect(html).not.toContain("Set up a new Workfront instance (administrator only)");
                    expect(html).not.toContain("Connect organization</button>");
                    for (const label of ["Check panel-only sign-in", "Developer connection", "Remember this browser for up to 30 days",
                        "Open experimental submission form", "experimental", 'id="workfront-token"']) expect(html).not.toContain(label);
                } else {
                    expect(html).toContain("Sign in to Workfront");
                    expect(html).toContain("Check panel-only sign-in");
                    expect(html).toContain("Workfront administrator setup");
                    expect(html).not.toContain("Developer connection");
                    expect(html).not.toContain('id="workfront-host"');
                    expect(html).not.toContain("Sign in to registered instance");
                }
            }
        } finally { vi.unstubAllGlobals(); vi.resetModules(); }
    });
});

describe("deleted tenant fresh customer setup", () => {
    it.each(["FIRST_TIME_RESET", "TENANT_NOT_CONFIGURED", "SESSION_EXPIRED", "SESSION_INVALID", "NETWORK_ERROR"])(
        "restores the appropriate onboarding after %s", async code => {
            let cleanup: ReturnType<React.EffectCallback>;
            try {
                vi.stubGlobal("__ADDON_DEPLOYMENT__", { ...defaultDeployment, serviceMode: "multiTenant" });
                vi.resetModules();
                const selected = await import("../src/services/session");
                const { IntegrationError: SelectedError } = await import("../src/services/http");
                const host = "customer.my.workfront.adobe.com";
                vi.spyOn(selected, "rememberedTenantHost").mockResolvedValue(code === "FIRST_TIME_RESET" ? null : host);
                const resume = vi.spyOn(selected, "restoreRememberedTenantSession").mockRejectedValue(new SelectedError("Synthetic resume failure", code));
                const forget = vi.spyOn(selected, "forgetTenantBrowserReference").mockResolvedValue();
                const { default: App } = await import("../src/components/App");
                const storage = {};
                const authorize = vi.fn();
                const sdk = { app: { ui: { theme: "light" }, oauth: { authorize } },
                    instance: { clientStorage: storage } } as AddOnSDKAPI;
                versionPanelState.current = { values: new Map(), index: 0 };
                const effects: React.EffectCallback[] = [];
                startupEffects.current = effects;
                renderToStaticMarkup(<App addOnUISdk={sdk} />);
                cleanup = effects[0]!();
                const snapshot = () => {
                    versionPanelState.current!.index = 0;
                    return renderToStaticMarkup(<App addOnUISdk={sdk} />);
                };
                await vi.waitFor(() => expect(snapshot()).not.toContain("Restoring your Workfront connection"));
                const html = snapshot();
                if (code === "TENANT_NOT_CONFIGURED" || code === "FIRST_TIME_RESET") {
                    if (code === "TENANT_NOT_CONFIGURED") expect(forget).toHaveBeenCalledExactlyOnceWith(storage, host);
                    else {
                        expect(forget).not.toHaveBeenCalled();
                        expect(resume).not.toHaveBeenCalled();
                    }
                    expect(html).toContain("Start with new customer setup");
                    expect(html).toMatch(/id="tenant-workfront-host"[^>]*value=""/);
                    expect(html).not.toContain("Connect organization</button>");
                    expect(html).not.toContain("Synthetic resume failure");
                    expect(html).not.toContain("time to sign in again");
                } else {
                    expect(forget).not.toHaveBeenCalled();
                    expect(html).toContain("Synthetic resume failure");
                    expect(html).toContain('value="customer"');
                    expect(html).toContain("Sign in again");
                    expect(html).not.toContain("Start with new customer setup");
                }
                expect(authorize).not.toHaveBeenCalled();
            } finally {
                if (typeof cleanup === "function") cleanup();
                versionPanelState.current = undefined; startupEffects.current = undefined;
                vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.resetModules();
            }
        });

    it.each([false, true])("preserves the entered subdomain when unregistered sign-in opens setup (cleanup failure: %s)", async cleanupFails => {
        const host = "customer.my.workfront.adobe.com";
        const storage = {};
        const oauth = { authorize: vi.fn() };
        const sdk = { app: { oauth }, instance: { clientStorage: storage } } as AddOnSDKAPI;
        const onUnregistered = vi.fn();
        const onConnect = vi.fn();
        vi.spyOn(sessions, "startRememberedTenantSession").mockRejectedValue(
            new IntegrationError("An administrator must register this instance first.", "TENANT_NOT_CONFIGURED"));
        const forget = vi.spyOn(sessions, "forgetTenantBrowserReference");
        if (cleanupFails) forget.mockRejectedValue(new Error("Synthetic browser storage failure"));
        else forget.mockResolvedValue();
        const register = vi.spyOn(tenantSetup, "registerTenantConnection");
        const check = vi.spyOn(tenantSetup, "beginTenantSetup");
        versionPanelState.current = { values: new Map(), index: 0 };
        const snapshot = () => {
            versionPanelState.current!.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<MultiTenantConnection sdk={sdk} onConnect={onConnect}
                onUnregistered={onUnregistered} initialHost={host} signInRequired />);
        };
        try {
            snapshot();
            await buttonActions.get("Sign in again")!();
            expect(forget).toHaveBeenCalledExactlyOnceWith(storage, host);
            const html = snapshot();
            if (cleanupFails) {
                expect(html).toContain("Synthetic browser storage failure");
                expect(html).not.toContain("Start with new customer setup");
                expect(onUnregistered).not.toHaveBeenCalled();
            } else {
                expect(html).toContain("Connect your organization");
                expect(html).toContain('class="connection-instance">customer.my.workfront.adobe.com');
                expect(html).not.toContain('id="tenant-workfront-host"');
                expect(html).not.toContain("Sign in to registered instance</button>");
                expect(html).not.toContain("Sign in and check administrator setup");
                expect(html).not.toContain("Sign in and set up deletion subscriptions");
                expect(html.match(/>Connect organization<\/button>/g)).toHaveLength(1);
                expect(html).not.toContain("time to sign in again");
                expect(html).not.toContain("TENANT_NOT_CONFIGURED");
                expect(onUnregistered).toHaveBeenCalledOnce();
            }
            expect(onConnect).not.toHaveBeenCalled();
            expect(register).not.toHaveBeenCalled();
            expect(check).not.toHaveBeenCalled();
            expect(oauth.authorize).not.toHaveBeenCalled();
            if (!cleanupFails) {
                await buttonActions.get("Change instance or account")!();
                expect(snapshot()).toMatch(/id="tenant-workfront-host"[^>]*value="customer"/);
            }
        } finally { versionPanelState.current = undefined; vi.restoreAllMocks(); }
    });

    it.each([
        { completed: false, automatic: false, cleanupFails: false },
        { completed: false, automatic: true, cleanupFails: false },
        { completed: true, automatic: true, cleanupFails: false },
        { completed: false, automatic: true, cleanupFails: true }
    ])("forgets accepted deletion without hiding cleanup ($completed complete; automatic: $automatic; storage failure: $cleanupFails)", async ({ completed, automatic, cleanupFails }) => {
        const host = "customer.my.workfront.adobe.com";
        const job = {
            jobId: "550e8400-e29b-41d4-a716-446655440000", message: "Synthetic cleanup",
            blockers: [], retryAllowed: false
        };
        const context: OrganizationDeletionContext = completed ? {
            disabled: true, systemAdmin: true, workfrontHost: host, imsOrgId: "1".repeat(24) + "@AdobeOrg",
            removed: true, reconnectAllowed: true,
            deletion: { supported: true, consentRequired: false, retentionDays: 30,
                job: { ...job, blockers: [], status: "complete", phase: "completed" } }
        } : {
            disabled: true, systemAdmin: true, workfrontHost: host, imsOrgId: "1".repeat(24) + "@AdobeOrg",
            tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa",
            revision: "a".repeat(64),
            deletion: { supported: true, consentRequired: false, retentionDays: 30,
                job: { ...job, status: "running", phase: "removing_database", automatic,
                    removeBy: "2026-12-19T16:30:00.000Z" } }
        };
        const getContext = vi.fn().mockResolvedValue(context);
        const start = vi.fn();
        vi.spyOn(organizationDeletion, "createOrganizationDeletionClient").mockReturnValue({ getContext, start });
        const onLeave = vi.fn().mockResolvedValue(undefined);
        const onAccountDeleted = vi.fn();
        if (cleanupFails) onAccountDeleted.mockRejectedValue(new Error("Synthetic browser storage failure"));
        else onAccountDeleted.mockResolvedValue(undefined);
        versionPanelState.current = { values: new Map(), index: 0 };
        const snapshot = () => {
            versionPanelState.current!.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<OrganizationDisabled host={host} oauth={{ authorize: vi.fn() }}
                onLeave={onLeave} onAccountDeleted={onAccountDeleted} />);
        };
        try {
            snapshot();
            await buttonActions.get("Sign in to verify administrator access")!();
            const html = snapshot();
            const label = completed ? "Start new customer setup" : automatic ? "Return to sign in" : "Leave removal for now";
            expect(html).toContain(label);
            if (completed || automatic) expect(onAccountDeleted).toHaveBeenCalledOnce();
            else expect(onAccountDeleted).not.toHaveBeenCalled();
            if (cleanupFails) {
                expect(html).toContain("Synthetic browser storage failure");
                expect(html).toContain("Organization add-on account deleted");
                expect(html).not.toContain("Delete organization and add-on data");
            }
            await buttonActions.get(label)!();
            expect(onLeave).toHaveBeenCalledExactlyOnceWith(completed || automatic);
            expect(start).not.toHaveBeenCalled();
        } finally { versionPanelState.current = undefined; vi.restoreAllMocks(); }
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
    it("uses one explicit organization action, preserves remembered sign-in and allows safe reconciliation after failure", async () => {
        let fail: ((error: Error) => void) | undefined;
        const connect = vi.spyOn(sessions, "startRememberedTenantSession").mockRejectedValueOnce(
            new IntegrationError("Not registered", "TENANT_NOT_CONFIGURED")).mockImplementationOnce(() =>
            new Promise((resolve, reject) => { fail = reject; }));
        vi.spyOn(sessions, "forgetTenantBrowserReference").mockResolvedValue();
        const provision = vi.spyOn(tenantSetup, "provisionTenantSubscriptions");
        const preflight = vi.spyOn(tenantSetup, "beginTenantSetup");
        const onConnect = vi.fn();
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        const storage = {};
        const host = "customer.my.workfront.adobe.com";
        versionPanelState.current = { values: new Map(), index: 0 };
        const snapshot = () => {
            versionPanelState.current!.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<MultiTenantConnection sdk={{ app: { oauth }, instance: {
                clientStorage: storage } } as AddOnSDKAPI} initialHost={host} onConnect={onConnect} />);
        };
        try {
            snapshot();
            const signIn = buttonActions.get("Sign in to registered instance")!;
            await signIn();
            const html = snapshot();
            expect(html).toContain("No Express files or Workfront documents are changed");
            expect(connect).toHaveBeenCalledTimes(1);
            const click = buttonActions.get("Connect organization")!;
            const pending = click();
            await click();
            await signIn();
            expect(connect).toHaveBeenCalledTimes(2);
            expect(connect).toHaveBeenLastCalledWith(oauth, storage, host, { setupOrganization: true });
            expect(provision).not.toHaveBeenCalled();
            expect(preflight).not.toHaveBeenCalled();
            expect(onConnect).not.toHaveBeenCalled();
            fail?.(new Error("Synthetic unknown provisioning outcome"));
            await pending;
            expect(snapshot()).toContain("Synthetic unknown provisioning outcome");
            expect(buttonActions.has("Connect organization")).toBe(true);
        } finally {
            versionPanelState.current = undefined; vi.restoreAllMocks();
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
    it("tells an unregistered non-admin to contact an administrator without offering setup actions", async () => {
        const discovery = vi.spyOn(tenantSetup, "beginTenantSetup");
        const remember = vi.spyOn(sessions, "startRememberedTenantSession").mockRejectedValue(
            new IntegrationError("Contact an administrator", "TENANT_SETUP_ADMIN_REQUIRED"));
        vi.spyOn(sessions, "forgetTenantBrowserReference").mockResolvedValue();
        const configure = vi.spyOn(tenantSetup, "connectTenantOrganization");
        const onConnect = vi.fn();
        const oauth = { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() };
        versionPanelState.current = { values: new Map(), index: 0 };
        const snapshot = () => {
            versionPanelState.current!.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<MultiTenantConnection sdk={{ app: { oauth }, instance: {
                clientStorage: {} } } as AddOnSDKAPI} initialHost="customer.my.workfront.adobe.com" onConnect={onConnect} />);
        };
        try {
            snapshot();
            await buttonActions.get("Sign in to registered instance")!();
            const html = snapshot();
            expect(html).toContain("Contact your Workfront system administrator");
            expect(html).toContain("customer.my.workfront.adobe.com");
            expect(html).not.toContain("Connect organization</button>");
            expect(html).not.toContain("Sign in to registered instance</button>");
            expect(html).not.toContain("Sign in and check administrator setup");
            expect(html).not.toContain("Sign in and set up deletion subscriptions");
            expect(discovery).not.toHaveBeenCalled();
            expect(configure).not.toHaveBeenCalled();
            expect(remember).toHaveBeenCalledOnce();
            expect(onConnect).not.toHaveBeenCalled();
        } finally {
            versionPanelState.current = undefined; vi.restoreAllMocks();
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
            const connectClick = buttonActions.get("Sign in to Workfront");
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

describe("whole-bundle reconnect review", () => {
    it("blocks old bundles without complete membership rather than offering a partial restore", () => {
        const settings = { workfrontHost: "example.my.workfront.adobe.com", proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType: "Bearer" as const,
            tenantConnection: { tenantId: "current-tenant-aaaaaaaa", connectionId: "current-connection-aaaaaaaa" } };
        const bundles = recoveryBundles(settings, [{
            id: "00000000-0000-4000-8000-000000000010", workfrontHost: settings.workfrontHost,
            tenantConnection: { tenantId: "previous-tenant-aaaaaaaa", connectionId: "previous-connection-aaaaaaaa" }
        }], []);
        const html = renderToStaticMarkup(<ReconnectPreviousSubmissions
            sdk={{ app: { on: vi.fn(), off: vi.fn() } } as AddOnSDKAPI} settings={settings} bundles={bundles}
            externalBusy={false} onOpen={vi.fn()} onBusyChange={vi.fn()} onDone={vi.fn()} />);
        expect(html).toContain("complete original bundle membership was not saved");
        expect(html).not.toContain("<button");
        expect(html).not.toContain("<a ");
    });

    it.each(["verified", "denied"] as const)("offers one bundle action and waits for every document to be %s", async outcome => {
        const settings = { workfrontHost: "example.my.workfront.adobe.com", proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType: "Bearer" as const,
            tenantConnection: { tenantId: "current-tenant-aaaaaaaa", connectionId: "current-connection-aaaaaaaa" } };
        const previous = { tenantId: "previous-tenant-aaaaaaaa", connectionId: "previous-connection-aaaaaaaa" };
        const receipts = ["a", "b"].map((id, index) => ({
            documentId: id.repeat(32), documentVersionId: "e".repeat(32),
            submissionId: `00000000-0000-4000-8000-00000000000${index}`,
            workfrontHost: settings.workfrontHost, tenantConnection: previous,
            fileName: `Page ${index + 1}.jpg`, submittedAt: "2026-12-18T12:00:00Z",
            format: "jpg" as const, scope: "entireDocument" as const
        }));
        const reference: GroupReference = {
            id: "00000000-0000-4000-8000-000000000010", workfrontHost: settings.workfrontHost, tenantConnection: previous,
            recovery: { format: "jpg", scope: "entireDocument", pageCount: 2,
                files: receipts.map((receipt, index) => [receipt.documentId, receipt.documentVersionId, receipt.submissionId, `page-${index}`]),
                excluded: [] }
        };
        const bundles = recoveryBundles(settings, [reference], receipts);
        const context = (index: number) => ({
            documentId: receipts[index]!.documentId, documentVersionId: "f".repeat(32),
            projectId: "c".repeat(32), name: receipts[index]!.fileName, version: "2",
            approvalExists: false, pending: false, canRecall: false, canAddVersion: true
        });
        let finish!: (value: ReturnType<typeof context>) => void;
        let fail!: (error: Error) => void;
        const last = new Promise<ReturnType<typeof context>>((resolve, reject) => { finish = resolve; fail = reject; });
        const inspect = vi.spyOn(VersioningClient.prototype, "inspectAssociation").mockResolvedValueOnce(context(0)).mockReturnValueOnce(last);
        const limits = vi.spyOn(WorkfrontClient.prototype, "getStatusConcurrency").mockResolvedValue({ perUser: 2, perTenant: 5 });
        const sdk = { app: { on: vi.fn(), off: vi.fn(), document: {
            id: vi.fn().mockResolvedValue("source"), title: vi.fn().mockResolvedValue("Campaign"),
            isPresentation: vi.fn().mockResolvedValue(false),
            getPagesMetadata: vi.fn().mockResolvedValue([0, 1].map(index => ({ id: `page-${index}`, title: `Page ${index + 1}` })))
        } }, constants: { Range: { entireDocument: "entireDocument" } } } as AddOnSDKAPI;
        versionPanelState.current = { values: new Map(), index: 0 };
        const onDone = vi.fn();
        const onOpen = vi.fn();
        const onBusyChange = vi.fn();
        const renderReview = () => {
            versionPanelState.current!.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<ReconnectPreviousSubmissions sdk={sdk} settings={settings} bundles={bundles}
                externalBusy={false} onOpen={onOpen} onBusyChange={onBusyChange} onDone={onDone} />);
        };
        const cleanups: (() => void)[] = [];
        try {
            const effects: React.EffectCallback[] = [];
            startupEffects.current = effects;
            expect(renderReview()).toContain("Review and reconnect bundle");
            startupEffects.current = undefined;
            for (const effect of effects) {
                const cleanup = effect(); if (typeof cleanup === "function") cleanups.push(cleanup);
            }
            buttonActions.get("Review and reconnect bundle")!();
            await vi.waitFor(() => expect(inspect).toHaveBeenCalledTimes(2));
            const pending = renderReview();
            expect(pending.match(/>Reconnect entire bundle</g)).toHaveLength(1);
            expect(pending).toMatch(/<button[^>]*disabled[^>]*>Reconnect entire bundle/);
            expect(pending).toContain("Page 1.jpg");
            expect(pending).toContain("Page 2.jpg");
            if (outcome === "denied") fail(new Error("Document access denied"));
            else finish(context(1));
            await vi.waitFor(() => expect(renderReview()).not.toContain("<sp-progress-circle"));
            const reviewed = renderReview();
            if (outcome === "denied") {
                expect(reviewed).toContain("Document access denied");
                expect(reviewed).toMatch(/<button[^>]*disabled[^>]*>Reconnect entire bundle/);
            } else {
                expect(reviewed).not.toMatch(/<button[^>]*disabled[^>]*>Reconnect entire bundle/);
            }
            expect(onDone).not.toHaveBeenCalled();
        } finally {
            for (const cleanup of cleanups) cleanup();
            versionPanelState.current = undefined; startupEffects.current = undefined;
            inspect.mockRestore(); limits.mockRestore();
        }
    });
});

describe("forgetting previous document links in the panel", () => {
    it.each(["success", "failure", "navigation"] as const)("requires confirmation and handles %s without changing current links", async outcome => {
        const settings = {
            workfrontHost: "example.my.workfront.adobe.com", proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType: "Bearer" as const,
            tenantConnection: { tenantId: "current-tenant-aaaaaaaa", connectionId: "current-connection-aaaaaaaa" }
        };
        const previous = { tenantId: "previous-tenant-aaaaaaaa", connectionId: "previous-connection-aaaaaaaa" };
        const oldReceipt = {
            submissionId: "submission", documentId: "document", documentVersionId: "version",
            workfrontHost: settings.workfrontHost, fileName: "Previous.mp4", tenantConnection: previous,
            submittedAt: "2026-12-18T12:00:00Z", format: "mp4" as const, scope: "currentPage" as const
        };
        const currentReceipt = { ...oldReceipt, tenantConnection: settings.tenantConnection, fileName: "Current.mp4" };
        const reference: GroupReference = { id: "previous-group", workfrontHost: settings.workfrontHost, tenantConnection: previous };
        const history = { context: { expressDocumentId: "source", rootId: "root" }, copied: false,
            collection: { version: 2 as const, expressDocumentId: "source", omitted: 0, receipts: [oldReceipt, currentReceipt] } };
        const load = vi.spyOn(DocumentReceipts.prototype, "load").mockResolvedValue(history);
        const references = vi.spyOn(VersionGroups.prototype, "references").mockResolvedValue([reference]);
        const context = vi.spyOn(VersioningClient.prototype, "context").mockResolvedValue({
            documentId: "document", documentVersionId: "version", projectId: "project", name: "Current.mp4",
            version: "1", approvalExists: false, pending: false, canRecall: false, canAddVersion: true
        });
        const evidence = vi.spyOn(WorkfrontClient.prototype, "getTenantDeletionEvidence").mockResolvedValue({
            evidence: [], automaticCleanup: false
        });
        const forget = vi.spyOn(VersionGroups.prototype, "forgetPreviousDocumentLink").mockImplementation(async () => {
            if (outcome === "failure") throw new Error("Express metadata is read-only");
            load.mockResolvedValue({ ...history, collection: { ...history.collection, receipts: [currentReceipt] } });
            references.mockResolvedValue([]);
        });
        const onChanged = vi.fn();
        const on = vi.fn<(event: unknown, listener: () => void) => void>();
        const sdk = { app: { on, off: vi.fn(), document: { id: vi.fn().mockResolvedValue("source") } } } as AddOnSDKAPI;
        const cleanups: (() => void)[] = [];
        versionPanelState.current = { values: new Map(), index: 0 };
        const snapshot = () => {
            versionPanelState.current!.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<SubmissionVersions sdk={sdk} settings={settings} revision={0}
                onOpen={vi.fn()} onChanged={onChanged} uploadsAllowed={false} />);
        };
        const label = "Forget previous document link";
        try {
            const effects: React.EffectCallback[] = [];
            startupEffects.current = effects;
            snapshot();
            startupEffects.current = undefined;
            for (const effect of effects) {
                const cleanup = effect();
                if (typeof cleanup === "function") cleanups.push(cleanup);
            }
            await vi.waitFor(() => {
                const html = snapshot();
                expect(html).toContain(label);
                expect(html).not.toContain("<sp-progress-circle");
            });
            expect(snapshot().match(/>Forget previous document link<\/button>/g)).toHaveLength(1);
            expect(snapshot()).toContain("Current.mp4");
            buttonActions.get(label)!();
            const confirmation = snapshot();
            expect(confirmation).toContain("for all collaborators?");
            expect(confirmation).toContain("No Workfront documents, approvals, or current-connection links are changed");
            expect(forget).not.toHaveBeenCalled();
            buttonActions.get("Keep link")!();
            expect(snapshot()).not.toContain("for all collaborators?");
            expect(forget).not.toHaveBeenCalled();
            buttonActions.get(label)!();
            snapshot();
            if (outcome === "navigation") {
                on.mock.calls[0]![1]();
                expect(snapshot()).not.toContain(label);
                expect(forget).not.toHaveBeenCalled();
                expect(onChanged).not.toHaveBeenCalled();
                return;
            }
            const confirm = buttonActions.get(label)!;
            confirm();
            confirm();
            await vi.waitFor(() => expect(snapshot()).toContain(outcome === "success" ?
                "The previous document link was forgotten" : "The previous document link could not be forgotten. Express metadata is read-only"));
            expect(forget).toHaveBeenCalledExactlyOnceWith(history.context, {
                workfrontHost: settings.workfrontHost, tenantConnection: settings.tenantConnection
            }, [expect.objectContaining({ documentId: oldReceipt.documentId, tenantConnection: previous })], [reference]);
            if (outcome === "failure") {
                expect(onChanged).not.toHaveBeenCalled();
                expect(snapshot()).toContain("Previous.mp4");
            } else {
                expect(onChanged).toHaveBeenCalledOnce();
                const cleanup = effects[effects.length - 1]!();
                if (typeof cleanup === "function") cleanups.push(cleanup);
                await vi.waitFor(() => {
                    const html = snapshot();
                    expect(html).not.toContain(label);
                    expect(html).not.toContain("Previous.mp4");
                    expect(html).not.toContain("Previous submission bundle");
                    expect(html).toContain("Current.mp4");
                });
            }
        } finally {
            cleanups.forEach(cleanup => cleanup());
            versionPanelState.current = undefined;
            startupEffects.current = undefined;
            for (const spy of [load, references, context, evidence, forget]) spy.mockRestore();
        }
    });
});

describe("concurrent panel status", () => {
    it.each(["ready", "unavailable"] as const)("uses discovered limits and shows %s discovery outcomes", async outcome => {
        const settings = {
            workfrontHost: "example.my.workfront.adobe.com", proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType: "Bearer" as const,
            tenantConnection: { tenantId: "tenant-synthetic-aaaaaaaa", connectionId: "connection-synthetic-aaaaaaaa" }
        };
        const group: SubmissionGroup = {
            id: "group", sourceDocumentId: "source", projectId: "project", projectName: "Campaign project",
            format: "jpg", scope: "entireDocument", pageCount: 4, revision: 1,
            files: ["a", "b", "c", "d"].map(id => ({
                artifactId: id, documentId: id, documentVersionId: `version-${id}`,
                fileName: `${id}.jpg`, templateId: "template", submissionId: `submission-${id}`
            }))
        };
        const pending = new Map<string, {
            resolve: (value: Awaited<ReturnType<VersioningClient["context"]>>) => void;
            reject: (error: Error) => void;
        }>();
        const context = vi.spyOn(VersioningClient.prototype, "context").mockImplementation(id =>
            new Promise((resolve, reject) => pending.set(id, { resolve, reject })));
        const discovery = vi.spyOn(WorkfrontClient.prototype, "getStatusConcurrency");
        if (outcome === "ready") discovery.mockResolvedValue({ perUser: 2, perTenant: 5 });
        else discovery.mockRejectedValue(new Error("Concurrency discovery failed"));
        const getGroup = vi.spyOn(VersioningClient.prototype, "getGroup").mockResolvedValue(group);
        const evidence = vi.spyOn(WorkfrontClient.prototype, "getTenantDeletionEvidence").mockResolvedValue({
            evidence: [], automaticCleanup: false
        });
        const references = vi.spyOn(VersionGroups.prototype, "references").mockResolvedValue([
            { id: group.id, workfrontHost: settings.workfrontHost, tenantConnection: settings.tenantConnection }
        ]);
        const loadReceipts = vi.spyOn(DocumentReceipts.prototype, "load").mockResolvedValue({
            context: { expressDocumentId: "source", rootId: "root" }, copied: false, collection: undefined
        });
        const sdk = { app: { on: vi.fn(), off: vi.fn(), document: {
            id: vi.fn().mockResolvedValue("source")
        } } } as AddOnSDKAPI;
        versionPanelState.current = { values: new Map(), index: 0 };
        const renderPanel = () => {
            versionPanelState.current!.index = 0;
            return renderToStaticMarkup(<SubmissionVersions sdk={sdk} settings={settings} revision={0}
                onOpen={vi.fn()} onChanged={vi.fn()} uploadsAllowed={false} />);
        };
        const cleanups: (() => void)[] = [];
        try {
            const effects: React.EffectCallback[] = [];
            startupEffects.current = effects;
            renderPanel();
            startupEffects.current = undefined;
            for (const effect of effects) {
                const cleanup = effect();
                if (typeof cleanup === "function") cleanups.push(cleanup);
            }
            await vi.waitFor(() => expect(discovery).toHaveBeenCalledOnce());
            if (outcome === "unavailable") {
                await vi.waitFor(() => expect(renderPanel().match(/Concurrency discovery failed/g)).toHaveLength(4));
                expect(context).not.toHaveBeenCalled();
                expect(renderPanel()).not.toContain("<sp-progress-circle");
            } else {
                await vi.waitFor(() => expect(context.mock.calls).toEqual([["a"], ["b"]]));
                pending.get("b")!.resolve({ documentId: "b", documentVersionId: "version-b", projectId: "project",
                    name: "b.jpg", version: "2", approvalExists: false, pending: false, canRecall: false, canAddVersion: true });
                await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(3));
                expect(renderPanel()).toContain("<strong>Workfront Version:</strong> 2");
                pending.get("c")!.reject(new Error("Document lookup failed"));
                await vi.waitFor(() => expect(context).toHaveBeenCalledTimes(4));
                expect(renderPanel()).toContain("Document lookup failed");
                for (const id of ["a", "d"]) pending.get(id)!.resolve({
                    documentId: id, documentVersionId: `version-${id}`, projectId: "project", name: `${id}.jpg`,
                    version: "1", approvalExists: false, pending: false, canRecall: false, canAddVersion: true
                });
                await vi.waitFor(() => expect(renderPanel()).not.toContain("<sp-progress-circle"));
            }
        } finally {
            for (const cleanup of cleanups) cleanup();
            versionPanelState.current = undefined;
            startupEffects.current = undefined;
            for (const spy of [context, discovery, getGroup, evidence, references, loadReceipts]) spy.mockRestore();
        }
    });
});

describe("version update preparation", () => {
    it.each(["completed", "failed"] as const)("shows live checklist progress for a %s MP4 export", async outcome => {
        const group: SubmissionGroup = {
            id: "group", sourceDocumentId: "source", projectId: "project", projectName: "Campaign project",
            format: "mp4", scope: "entireDocument", pageCount: 1, revision: 1,
            files: [{ artifactId: "artifact", documentId: "document", documentVersionId: "version-1",
                fileName: "Campaign.mp4", templateId: "template", submissionId: "previous" }]
        };
        const getGroup = vi.spyOn(VersioningClient.prototype, "getGroup").mockResolvedValue(group);
        const deletionStatus = vi.spyOn(WorkfrontClient.prototype, "getDeletionStatus").mockResolvedValue({
            enabled: false, deleted: []
        });
        const context = vi.spyOn(VersioningClient.prototype, "context").mockResolvedValue({
            documentId: "document", documentVersionId: "version-1", projectId: "project",
            name: "Campaign.mp4", version: "1", approvalExists: false, pending: false, canRecall: false, canAddVersion: true
        });
        const references = vi.spyOn(VersionGroups.prototype, "references").mockResolvedValue([
            { id: group.id, workfrontHost: "example.my.workfront.adobe.com" }
        ]);
        const remember = vi.spyOn(VersionGroups.prototype, "remember").mockResolvedValue(undefined);
        const loadReceipts = vi.spyOn(DocumentReceipts.prototype, "load").mockResolvedValue({
            context: { expressDocumentId: "source", rootId: "root" }, copied: false, collection: undefined
        });
        const recordReceipt = vi.spyOn(DocumentReceipts.prototype, "record").mockResolvedValue({
            version: 1, expressDocumentId: "source", receipts: [], omitted: 0
        });
        const listTemplates = vi.spyOn(ApprovalProxyClient.prototype, "listTemplates").mockResolvedValue([
            { templateId: "template", name: "Review" }
        ]);
        const getTemplate = vi.spyOn(ApprovalProxyClient.prototype, "getTemplate").mockResolvedValue({
            templateId: "template", name: "Review", stages: [{ stageId: "stage", name: "Review",
                participants: [{ participantId: "user", participantType: "USER", participantRole: "approver" }] }]
        });
        let finishValidation!: (value: SubmissionGroup) => void;
        const validation = new Promise<SubmissionGroup>(resolve => { finishValidation = resolve; });
        let finishExport!: (value: { blob: Blob }[]) => void;
        let failExport!: (error: Error) => void;
        const rendition = new Promise<{ blob: Blob }[]>((resolve, reject) => { finishExport = resolve; failExport = reject; });
        const createRenditions = vi.fn().mockReturnValue(rendition);
        let finishCheckpoint!: () => void;
        const checkpoint = new Promise<void>(resolve => { finishCheckpoint = resolve; });
        const saveGroup = vi.spyOn(VersioningClient.prototype, "saveGroup").mockImplementation(async value => {
            await checkpoint;
            return { ...value, revision: value.revision + 1 };
        });
        let finishUpload!: (value: Awaited<ReturnType<WorkfrontClient["uploadDocument"]>>) => void;
        const upload = vi.spyOn(WorkfrontClient.prototype, "uploadDocument").mockReturnValue(
            new Promise(resolve => { finishUpload = resolve; }));
        const approval = vi.spyOn(ApprovalProxyClient.prototype, "createApproval").mockImplementation(async request => ({
            submissionId: request.submissionId, documentVersionId: request.documentVersionId,
            templateId: request.templateId, approvalGuid: "approval", status: "in review",
            isEsmAsset: true, frameSyncStatus: true
        }));
        const sdk = { app: { on: vi.fn(), off: vi.fn(), document: {
            id: vi.fn().mockResolvedValue("source"), title: vi.fn().mockResolvedValue("Campaign"),
            isPresentation: vi.fn().mockResolvedValue(false), exportAllowed: vi.fn().mockResolvedValue(true),
            getPagesMetadata: vi.fn().mockResolvedValue([{ id: "page", title: "Video",
                hasVideoContent: true, hasTemporalContent: true, hasAudioContent: false, hasAnimatedContent: false }]),
            createRenditions
        } }, constants: { Range: { entireDocument: "entireDocument" },
            RenditionFormat: { mp4: "mp4" }, RenditionIntent: { export: "export" } } } as AddOnSDKAPI;
        versionPanelState.current = { values: new Map(), index: 0 };
        const renderPanel = () => {
            versionPanelState.current!.index = 0;
            buttonActions.clear();
            return renderToStaticMarkup(<SubmissionVersions sdk={sdk} settings={{
                workfrontHost: "example.my.workfront.adobe.com", proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
                workfrontToken: "synthetic-token", workfrontTokenType: "Bearer"
            }} revision={0} onOpen={vi.fn()} onChanged={vi.fn()} />);
        };
        try {
            const effects: React.EffectCallback[] = [];
            startupEffects.current = effects;
            renderPanel();
            startupEffects.current = undefined;
            effects.forEach(effect => effect());
            await vi.waitFor(() => expect(renderPanel()).toContain(">Submit new version</button>"));
            buttonActions.get("Submit new version")!();
            await vi.waitFor(() => expect(renderPanel()).toContain(">Submit updated files for approval</button>"));
            getGroup.mockReturnValueOnce(validation);
            buttonActions.get("Submit updated files for approval")!();
            expect(renderPanel()).toContain('data-step="validation" data-state="active"');
            expect(createRenditions).not.toHaveBeenCalled();
            finishValidation(group);
            await vi.waitFor(() => expect(createRenditions).toHaveBeenCalledOnce());
            const exporting = renderPanel();
            expect(exporting).toContain('data-step="export" data-state="active"');
            expect(exporting).toContain('data-step="upload" data-state="pending"');
            expect(exporting.match(/<sp-progress-circle/g)).toHaveLength(1);
            expect(exporting).not.toContain("Preparing files for upload...");
            expect(upload).not.toHaveBeenCalled();
            if (outcome === "failed") {
                failExport(new Error("Video export failed"));
                await vi.waitFor(() => expect(renderPanel()).toContain("Video export failed"));
                const failed = renderPanel();
                expect(failed).toContain('data-step="export" data-state="failed"');
                expect(failed).toContain('data-step="upload" data-state="pending"');
                expect(failed).not.toContain("<sp-progress-circle");
                expect(saveGroup).not.toHaveBeenCalled();
                expect(upload).not.toHaveBeenCalled();
                expect(approval).not.toHaveBeenCalled();
            } else {
                finishExport([{ blob: new Blob(["video"], { type: "video/mp4" }) }]);
                await vi.waitFor(() => expect(saveGroup).toHaveBeenCalledOnce());
                const saving = renderPanel();
                expect(saving).toContain('data-step="export" data-state="complete"');
                expect(saving).toContain('data-step="upload" data-state="active"');
                expect(saving).not.toContain("Preparing submission...");
                expect(saving.match(/<sp-progress-circle/g)).toHaveLength(1);
                expect(upload).not.toHaveBeenCalled();
                finishCheckpoint();
                await vi.waitFor(() => expect(upload).toHaveBeenCalledOnce());
                const uploading = renderPanel();
                expect(uploading).toContain('data-step="export" data-state="complete"');
                expect(uploading).toContain('data-step="upload" data-state="active"');
                finishUpload({ ID: "document", currentVersionID: "version-2", name: "Campaign.mp4" });
                await vi.waitFor(() => expect(renderPanel()).toContain("Sent for approval"));
                expect(renderPanel().match(/data-state="complete"/g)).toHaveLength(4);
            }
            buttonActions.get("Back to home")!();
            expect(renderPanel()).not.toContain('aria-label="Submission steps"');
        } finally {
            versionPanelState.current = undefined;
            startupEffects.current = undefined;
            for (const spy of [getGroup, deletionStatus, context, references, remember, loadReceipts, recordReceipt,
                listTemplates, getTemplate, saveGroup, upload, approval]) spy.mockRestore();
        }
    });
});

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

    it("includes post-export preparation in the active upload step before files are available or uploads begin", () => {
        const props = { workfrontHost: "example.my.workfront.adobe.com", projectName: "Project", onNewSubmission: () => {} };
        for (const items of [[], [{ ...item, phase: "pending" as const, document: undefined, approval: undefined }],
            [1, 2].map(index => ({ ...item, submissionId: `pending-${index}`, phase: "pending" as const,
                document: undefined, approval: undefined }))]) {
            const preparing = renderToStaticMarkup(<SubmissionResults {...props} items={items} busy />);
            expect(preparing).not.toContain("Preparing submission...");
            expect(preparing).toContain('data-step="export" data-state="complete"');
            expect(preparing).toContain('data-step="upload" data-state="active"');
            expect(preparing).toContain('data-step="approval" data-state="pending"');
            expect(preparing).toContain('label="Upload to Workfront in progress"');
            expect(preparing.match(/<sp-progress-circle/g)).toHaveLength(1);
            const idle = renderToStaticMarkup(<SubmissionResults {...props} items={items} busy={false} />);
            expect(idle).toContain('data-step="upload" data-state="pending"');
            expect(idle).not.toContain("sp-progress-circle");
        }
    });

    it("keeps separate loading feedback for saving completed submission details", () => {
        const props = { workfrontHost: "example.my.workfront.adobe.com", projectName: "Project", onNewSubmission: () => {} };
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

    it("keeps fixed-instance sign-in OAuth-only even when developer mode is requested", () => {
        const props = { sdk: { app: { oauth: { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() } } } as AddOnSDKAPI, onConnect: vi.fn() };
        const normal = renderToStaticMarkup(<ConnectionSettings {...props} />);
        expect(normal).toContain(">Check panel-only sign-in</button>");
        expect(normal).toContain(">Sign in to Workfront</button>");
        expect(normal).not.toContain("Developer connection");
        expect(normal).not.toContain("Workfront access token");
        expect(normal).not.toContain("proxy action URL");
        const developer = renderToStaticMarkup(<ConnectionSettings {...props} developerMode />);
        expect(developer).toContain(">Sign in to Workfront</button>");
        expect(developer).toContain("Sign in and set up installation");
        for (const forbidden of ["Developer connection", "Workfront access token", "proxy action URL", 'id="workfront-host"']) {
            expect(developer).not.toContain(forbidden);
        }
    });

    it("does not reveal manual credentials when developer tools are disabled in the build", async () => {
        vi.stubGlobal("__ADDON_DEVTOOLS__", false);
        vi.resetModules();
        try {
            const HardenedSettings = (await import("../src/components/ConnectionSettings")).default;
            const html = renderToStaticMarkup(<HardenedSettings sdk={{ app: { oauth: { authorize: vi.fn<AddOnSDKAPI["app"]["oauth"]["authorize"]>() } } } as AddOnSDKAPI}
                onConnect={vi.fn()} developerMode />);
            expect(html).toContain(">Sign in to Workfront</button>");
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

    it("keeps the version row visible when Workfront does not report a version number", () => {
        const context = {
            documentId: "document", documentVersionId: "version-2", name: "Campaign.mp4", projectId: "project",
            version: "", approvalExists: true, status: "in review",
            pending: true, canRecall: false, canAddVersion: false
        };
        const html = renderToStaticMarkup(<VersionActions context={context} busy={false} />);
        expect(html).toContain("<strong>Workfront Version:</strong> Not reported<br/>");
        expect(html).toContain("<strong>Approval Status:</strong> in review");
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
        "presents %s as uncertain deletion or access guidance without confirming deletion", code => {
        const status = submissionLookupError(new IntegrationError("Version operations require your own confirmed add-on attachment.", code));
        expect(status.text).toBe("This document is unavailable. It may have been deleted, or your access may have changed.");
        expect(status.error).toBeUndefined();
        const html = renderToStaticMarkup(<DocumentLookupMessage status={status} />);
        expect(html).toContain('role="status"');
        expect(html).not.toContain('class="error"');
        expect(html).not.toContain("Version operations");
        expect(html).toContain("may have been deleted, or your access may have changed");
        expect(html).not.toContain("Clear");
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
