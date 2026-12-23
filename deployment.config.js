const { createHash } = require("node:crypto");
const defaults = require("./src/deployment.defaults.json");

const variables = {
    proxyBaseUrl: "EXPRESS_ADDON_PROXY_BASE_URL",
    spaClientId: "EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID",
    webClientId: "EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID",
    imsOrgId: "EXPRESS_ADDON_IMS_ORG_ID",
    workfrontHost: "EXPRESS_ADDON_WORKFRONT_HOST"
};

function readDeployment(environment, overrides = {}) {
    const serviceMode = overrides.EXPRESS_ADDON_SERVICE_MODE ?? environment.EXPRESS_ADDON_SERVICE_MODE ?? "singleTenant";
    if (!["singleTenant", "multiTenant"].includes(serviceMode)) {
        throw new Error("EXPRESS_ADDON_SERVICE_MODE must be singleTenant or multiTenant.");
    }
    if (Object.values(variables).some(name => overrides[name] !== undefined)) environment = overrides;
    if (Object.values(variables).every(name => environment[name] === undefined)) {
        return { ...defaults, serviceMode, workfrontHost: serviceMode === "singleTenant" ? defaults.workfrontHost : "" };
    }
    const deployment = { serviceMode, workfrontHost: "" };
    for (const [field, name] of Object.entries(variables)) {
        if (field === "workfrontHost" && serviceMode === "multiTenant" &&
            (environment[name] === undefined || (typeof environment[name] === "string" && !environment[name].trim()))) {
            continue;
        }
        if (typeof environment[name] !== "string" || !environment[name].trim()) {
            throw new Error(`Set all deployment variables together; ${name} is required.`);
        }
        deployment[field] = environment[name].trim();
    }
    let url;
    try {
        url = new URL(deployment.proxyBaseUrl);
    } catch (error) {
        if (!(error instanceof TypeError)) throw error;
        throw new Error("EXPRESS_ADDON_PROXY_BASE_URL must be an absolute HTTPS Runtime package URL.");
    }
    if (url.protocol !== "https:" || url.username || url.password || url.port || url.search || url.hash ||
        !/^[a-z0-9-]+\.adobeioruntime\.net$/.test(url.hostname) ||
        !/^\/api\/v1\/web\/[A-Za-z0-9_.-]+\/?$/.test(url.pathname)) {
        throw new Error("EXPRESS_ADDON_PROXY_BASE_URL must be a namespaced HTTPS Runtime package URL without credentials, query or fragment.");
    }
    deployment.proxyBaseUrl = url.href.replace(/\/$/, "");
    if (!/^[A-Za-z0-9]{1,128}$/.test(deployment.spaClientId) ||
        !/^[A-Za-z0-9]{1,128}$/.test(deployment.webClientId) ||
        !/^[a-fA-F0-9]{24}@AdobeOrg$/.test(deployment.imsOrgId) ||
        (deployment.workfrontHost && !/^[a-z0-9-]+(?:\.my)?\.workfront(?:\.adobe)?\.com$/.test(deployment.workfrontHost))) {
        throw new Error("Deployment client IDs, IMS organization and Workfront hostname must be valid public configuration.");
    }
    deployment.sessionStorageKey = serviceMode === "multiTenant" && deployment.proxyBaseUrl === defaults.proxyBaseUrl &&
        deployment.webClientId === defaults.webClientId ? defaults.sessionStorageKey :
        `workfront.oauthSession.v2.${createHash("sha256")
            .update(JSON.stringify(serviceMode === "singleTenant"
                ? [deployment.proxyBaseUrl, deployment.webClientId, serviceMode, deployment.workfrontHost, deployment.imsOrgId]
                : [deployment.proxyBaseUrl, deployment.webClientId])).digest("hex")}`;
    return deployment;
}

module.exports = { readDeployment };
