import { createRequire } from "node:module";
import { afterEach, describe, expect, it, vi } from "vitest";
import defaults from "../src/deployment.defaults.json";
const { readDeployment }: {
    readDeployment(environment: Record<string, string | undefined>,
        overrides?: Record<string, string | undefined>): typeof defaults;
} = createRequire(import.meta.url)("../deployment.config.js");

const environment = {
    EXPRESS_ADDON_PROXY_BASE_URL: "https://synthetic-multitenantstage.adobeioruntime.net/api/v1/web/expressuraproxy/",
    EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID: "a".repeat(32),
    EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID: "b".repeat(32),
    EXPRESS_ADDON_IMS_ORG_ID: `${"0".repeat(24)}@AdobeOrg`,
    EXPRESS_ADDON_WORKFRONT_HOST: "synthetic.my.workfront.adobe.com"
};
afterEach(() => { vi.unstubAllGlobals(); vi.resetModules(); });

describe("public deployment configuration", () => {
    it("uses non-customer example defaults and never injects unrelated environment secrets", () => {
        expect(readDeployment({ OAUTH_WEB_CLIENT_SECRET: "synthetic-private-value" })).toEqual(defaults);
        const config = readDeployment({ ...environment, OAUTH_WEB_CLIENT_SECRET: "synthetic-private-value" });
        expect(config.proxyBaseUrl).toBe(environment.EXPRESS_ADDON_PROXY_BASE_URL.replace(/\/$/, ""));
        expect(JSON.stringify(config)).not.toContain("synthetic-private-value");
        expect(JSON.stringify(config)).not.toContain("OAUTH_WEB_CLIENT_SECRET");
    });
    it("validates service mode independently of workspace overrides and preserves single-tenant defaults", () => {
        expect(readDeployment({}).serviceMode).toBe("singleTenant");
        expect(readDeployment({ EXPRESS_ADDON_SERVICE_MODE: "multiTenant" })).toEqual({ ...defaults, serviceMode: "multiTenant" });
        expect(readDeployment(environment, { EXPRESS_ADDON_SERVICE_MODE: "multiTenant" }).proxyBaseUrl)
            .toBe(environment.EXPRESS_ADDON_PROXY_BASE_URL.replace(/\/$/, ""));
        expect(readDeployment({ ...environment, EXPRESS_ADDON_SERVICE_MODE: "multiTenant" },
            { EXPRESS_ADDON_SERVICE_MODE: "singleTenant" }).serviceMode).toBe("singleTenant");
        for (const mode of ["", "multitenant", "false"]) {
            expect(() => readDeployment({ EXPRESS_ADDON_SERVICE_MODE: mode })).toThrow("singleTenant or multiTenant");
        }
    });
    it("rejects partial workspace overrides and unsafe destinations rather than mixing workspace credentials", () => {
        expect(() => readDeployment({ EXPRESS_ADDON_PROXY_BASE_URL: environment.EXPRESS_ADDON_PROXY_BASE_URL })).toThrow("required");
        expect(() => readDeployment(environment, {
            EXPRESS_ADDON_PROXY_BASE_URL: "https://synthetic-production.adobeioruntime.net/api/v1/web/expressuraproxy"
        })).toThrow("required");
        expect(readDeployment({}, environment).webClientId).toBe(environment.EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID);
        for (const url of [
            "http://synthetic.adobeioruntime.net/api/v1/web/expressuraproxy",
            "https://user:password@synthetic.adobeioruntime.net/api/v1/web/expressuraproxy",
            "https://synthetic.adobeioruntime.net:8443/api/v1/web/expressuraproxy",
            "https://untrusted.example/api/v1/web/expressuraproxy",
            `${environment.EXPRESS_ADDON_PROXY_BASE_URL}?token=invalid`
        ]) expect(() => readDeployment({ ...environment, EXPRESS_ADDON_PROXY_BASE_URL: url })).toThrow();
        let failure: unknown;
        try {
            readDeployment({ ...environment, EXPRESS_ADDON_PROXY_BASE_URL: "synthetic-private-value" });
        } catch (error) {
            failure = error;
        }
        expect(failure).toBeInstanceOf(Error);
        expect(String(failure)).not.toContain("synthetic-private-value");
        expect(JSON.stringify(failure)).not.toContain("synthetic-private-value");
    });
    it("routes every action and public OAuth setting to the selected workspace and isolates saved sessions", async () => {
        const config = readDeployment(environment);
        vi.stubGlobal("__ADDON_DEPLOYMENT__", config);
        vi.resetModules();
        const selected = await import("../src/config");
        expect([
            selected.DEFAULT_APPROVAL_PROXY_URL, selected.DEFAULT_WORKFRONT_PROXY_URL,
            selected.DEFAULT_OAUTH_EXCHANGE_URL, selected.OAUTH_SESSION_URL
        ]).toEqual(["approval-proxy", "workfront-proxy", "oauth-code-exchange", "oauth-session"]
            .map(action => `${config.proxyBaseUrl}/${action}`));
        expect(selected.OAUTH_CLIENT_ID).toBe(environment.EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID);
        expect(selected.OAUTH_WEB_CLIENT_ID).toBe(environment.EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID);
        expect(selected.DEFAULT_IMS_ORG_ID).toBe(environment.EXPRESS_ADDON_IMS_ORG_ID);
        expect(selected.OAUTH_SESSION_STORAGE_KEY).not.toBe(defaults.sessionStorageKey);
        const production = readDeployment({ ...environment,
            EXPRESS_ADDON_PROXY_BASE_URL: "https://synthetic-production.adobeioruntime.net/api/v1/web/expressuraproxy" });
        expect(production.sessionStorageKey).not.toBe(config.sessionStorageKey);
        expect(readDeployment(environment).sessionStorageKey).toBe(config.sessionStorageKey);
        const fixed = readDeployment({ ...environment, EXPRESS_ADDON_SERVICE_MODE: "singleTenant" });
        const publisher = readDeployment({ ...environment, EXPRESS_ADDON_SERVICE_MODE: "multiTenant" });
        expect(fixed.sessionStorageKey).not.toBe(publisher.sessionStorageKey);
        expect(readDeployment({ ...environment,
            EXPRESS_ADDON_WORKFRONT_HOST: "another.my.workfront.adobe.com" }).sessionStorageKey).not.toBe(fixed.sessionStorageKey);
    });
});
