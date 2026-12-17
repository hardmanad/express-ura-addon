declare module "https://express.adobe.com/static/add-on-sdk/sdk.js" {
    export * from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
    export { default } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
}

declare module "*.css";

declare const __ADDON_DEVTOOLS__: boolean;
declare const __ADDON_DEPLOYMENT__: {
    serviceMode: "singleTenant" | "multiTenant";
    proxyBaseUrl: string;
    spaClientId: string;
    webClientId: string;
    imsOrgId: string;
    workfrontHost: string;
    sessionStorageKey: string;
};

declare module "add-on-sdk-document-sandbox" {
    export { default } from "@adobe/ccweb-add-on-sdk-types/add-on-sdk-document-sandbox";
}

declare module "express-document-sdk" {
    export * from "@adobe/ccweb-add-on-sdk-types/express-document-sdk";
}
