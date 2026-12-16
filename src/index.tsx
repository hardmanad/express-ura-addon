import React from "react";
import { createRoot } from "react-dom/client";
import App from "./components/App";
import LoadingIndicator from "./components/LoadingIndicator";

import addOnUISdk from "https://express.adobe.com/static/add-on-sdk/sdk.js";

const container = document.getElementById("root");
if (!container) throw new Error("The add-on root element is missing.");
const root = createRoot(container);
root.render(<LoadingIndicator label="Open this add-on inside Adobe Express to connect." />);
addOnUISdk.ready.then(() => {
    container.removeAttribute("role");
    root.render(<App addOnUISdk={addOnUISdk} />);
}).catch(() => {
    console.error("Adobe Express SDK initialization failed.");
    root.render(<p role="alert">Could not connect to Adobe Express. Refresh the add-on and try again.</p>);
});
