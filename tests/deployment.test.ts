import { createRequire } from "node:module";
import { spawnSync } from "node:child_process";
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
        expect(readDeployment({ EXPRESS_ADDON_SERVICE_MODE: "multiTenant" })).toEqual({
            ...defaults, serviceMode: "multiTenant", workfrontHost: ""
        });
        expect(readDeployment(environment, { EXPRESS_ADDON_SERVICE_MODE: "multiTenant" }).proxyBaseUrl)
            .toBe(environment.EXPRESS_ADDON_PROXY_BASE_URL.replace(/\/$/, ""));
        expect(readDeployment({ ...environment, EXPRESS_ADDON_SERVICE_MODE: "multiTenant" },
            { EXPRESS_ADDON_SERVICE_MODE: "singleTenant" }).serviceMode).toBe("singleTenant");
        for (const mode of ["", "multitenant", "false"]) {
            expect(() => readDeployment({ EXPRESS_ADDON_SERVICE_MODE: mode })).toThrow("singleTenant or multiTenant");
        }
    });
    it.each([undefined, "", "   "])("requires a fixed hostname only in singleTenant mode (%j)", host => {
        const workspace = { ...environment, EXPRESS_ADDON_WORKFRONT_HOST: host };
        expect(() => readDeployment({ ...workspace, EXPRESS_ADDON_SERVICE_MODE: "singleTenant" }))
            .toThrow("EXPRESS_ADDON_WORKFRONT_HOST is required");
        const publisher = readDeployment({ ...workspace, EXPRESS_ADDON_SERVICE_MODE: "multiTenant" });
        expect(publisher.workfrontHost).toBe("");
        expect(publisher.sessionStorageKey).toBe(readDeployment({
            ...environment, EXPRESS_ADDON_SERVICE_MODE: "multiTenant"
        }).sessionStorageKey);
        expect(readDeployment(environment, { ...workspace, EXPRESS_ADDON_SERVICE_MODE: "multiTenant" }))
            .toEqual(publisher);
    });
    it("still rejects invalid optional hostnames and incomplete multi-tenant workspaces", () => {
        for (const serviceMode of ["singleTenant", "multiTenant"]) {
            expect(() => readDeployment({ ...environment, EXPRESS_ADDON_SERVICE_MODE: serviceMode,
                EXPRESS_ADDON_WORKFRONT_HOST: "https://synthetic.my.workfront.adobe.com/path" }))
                .toThrow("Workfront hostname");
        }
        for (const name of [
            "EXPRESS_ADDON_PROXY_BASE_URL", "EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID",
            "EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID", "EXPRESS_ADDON_IMS_ORG_ID"
        ]) {
            expect(() => readDeployment({ ...environment, EXPRESS_ADDON_SERVICE_MODE: "multiTenant",
                EXPRESS_ADDON_WORKFRONT_HOST: undefined, [name]: undefined })).toThrow(`${name} is required`);
        }
    });
    it.each(["singleTenant", "multiTenant"])("enforces mode-specific host requirements in webpack (%s)", serviceMode => {
        const result = spawnSync(process.execPath, ["-e", `
            const config = require("./webpack.config");
            const plugin = config.plugins.find(plugin => plugin.definitions?.__ADDON_DEPLOYMENT__);
            console.log(plugin.definitions.__ADDON_DEPLOYMENT__);
        `], {
            cwd: new URL("..", import.meta.url),
            env: { ...process.env, ...environment, EXPRESS_ADDON_SERVICE_MODE: serviceMode,
                EXPRESS_ADDON_WORKFRONT_HOST: "", EXPRESS_ADDON_DEVTOOLS: "false" },
            encoding: "utf8"
        });
        expect(result.error).toBeUndefined();
        if (serviceMode === "singleTenant") {
            expect(result.status).not.toBe(0);
            expect(result.stderr).toContain("EXPRESS_ADDON_WORKFRONT_HOST");
        } else {
            expect(result.stderr).toBe("");
            expect(result.status).toBe(0);
            expect(JSON.parse(result.stdout)).toMatchObject({ serviceMode, workfrontHost: "" });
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
