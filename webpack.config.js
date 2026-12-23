const path = require("path");
const fs = require("node:fs");
const { parseEnv } = require("node:util");
const { readDeployment } = require("./deployment.config");
const { DefinePlugin } = require("webpack");
const HtmlWebpackPlugin = require("html-webpack-plugin");
const CopyWebpackPlugin = require("copy-webpack-plugin");

const isEnvProduction = process.env.NODE_ENV !== "development";
const environmentFile = path.join(__dirname, ".env");
const fileEnvironment = fs.existsSync(environmentFile) ? parseEnv(fs.readFileSync(environmentFile, "utf8")) : {};
const environment = {
    ...fileEnvironment,
    ...process.env
};
for (const name of [
    "EXPRESS_ADDON_SERVICE_MODE", "EXPRESS_ADDON_PROXY_BASE_URL", "EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID",
    "EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID", "EXPRESS_ADDON_IMS_ORG_ID",
    ...(environment.EXPRESS_ADDON_SERVICE_MODE === "singleTenant" ? ["EXPRESS_ADDON_WORKFRONT_HOST"] : [])
]) {
    if (!environment[name]?.trim()) throw new Error(`Set ${name} explicitly before building the add-on.`);
}
const deployment = readDeployment(fileEnvironment, process.env);
const developerTools = environment.EXPRESS_ADDON_DEVTOOLS ?? "true";
if (!["true", "false"].includes(developerTools)) {
    throw new Error("EXPRESS_ADDON_DEVTOOLS must be true or false.");
}
const developerToolsEnabled = developerTools === "true";

module.exports = {
    mode: isEnvProduction ? "production" : "development",
    devtool: developerToolsEnabled ? (isEnvProduction ? "source-map" : "eval-source-map") : false,
    entry: { index: "./src/index.tsx", sandbox: "./src/sandbox.ts" },
    experiments: {
        outputModule: true
    },
    output: {
        pathinfo: !isEnvProduction,
        path: path.resolve(__dirname, "dist"),
        module: true,
        filename: "[name].js"
    },
    externalsType: "module",
    externalsPresets: { web: true },
    externals: { "add-on-sdk-document-sandbox": "add-on-sdk-document-sandbox", "express-document-sdk": "express-document-sdk" },
    plugins: [
        new DefinePlugin({ __ADDON_DEVTOOLS__: JSON.stringify(developerToolsEnabled) }),
        new DefinePlugin({ __ADDON_DEPLOYMENT__: JSON.stringify(deployment) }),
        new HtmlWebpackPlugin({
            template: "src/index.html",
            scriptLoading: "module",
            chunks: ["index"]
        }),
        new CopyWebpackPlugin({
            patterns: [{ from: "src/manifest.json", to: "manifest.json" }]
        })
    ],
    module: {
        rules: [
            {
                test: /\.tsx?$/,
                use: {
                    loader: "ts-loader",
                    options: {
                        transpileOnly: true,
                        compilerOptions: { noEmit: false }
                    }
                },
                exclude: /node_modules/
            },
            {
                test: /(\.css)$/,
                use: ["style-loader", "css-loader"]
            }
        ]
    },
    resolve: {
        extensions: [".tsx", ".ts", ".js", ".css"]
    }
};
