# Workfront Approvals for Adobe Express

Adobe Express add-on for exporting content, attaching it to a Workfront project,
and submitting each exported file to Unified Review and Approval with Frame.io.

Generated from Adobe's `react-typescript` template. The iframe UI SDK exports content;
the Document Sandbox stores shared submission receipts and compact version-group references.
TypeScript stays on 5.9 for compatibility with the scaffold's `ts-loader` compiler API.

## Required App Builder backend

**This repository cannot run the integration on its own.** It contains the
Adobe Express panel and Document Sandbox, not the backend services.

The required proxy project is maintained separately:
**[Adobe App Builder Express URA Proxy](https://github.com/hardmanad/ab_expressuraproxy)**.
Access to that repository is required if it is private.

The backend handles OAuth code exchange and remembered sessions, authenticated
Workfront project searches, file staging and upload workers, Unified Review and
Approval requests, guarded version updates, and optional deletion-event cleanup.
The panel does not contact Workfront or its approval connector directly.

Before running this add-on:

1. Clone, configure and deploy the
   [backend project](https://github.com/hardmanad/ab_expressuraproxy), following its
   README. Backend Runtime actions use Node.js 22.
2. Configure the Adobe Developer Console user-authentication credentials and
   redirects described below. Keep client secrets and encryption keys on the
   backend only.
3. Update the public deployment settings in [src/config.ts](src/config.ts):
   Workfront hostname, OAuth client IDs and approved scopes, IMS organization,
   and the deployed action URLs. The checked-in settings are deployment-specific,
   not credentials or a universal configuration for other organizations.
4. Allow the actual Express add-on iframe origin in the backend and storage CORS
   configuration. Local development uses `https://localhost:5241`.
5. Verify the Workfront instance has the required ESM storage, Frame.io integration
   and document-review permissions for the authenticated users.

Deploy the backend before installing or updating the add-on. Building or
uploading `dist.zip` does **not** deploy the backend.

## Local development

Use Node.js 24 LTS (see [.nvmrc](.nvmrc)) and npm:

```sh
nvm use
npm ci
npm run typecheck
npm test
npm run build
npm start
```

The Adobe CLI serves the add-on at `https://localhost:5241`. On first use, complete the
CLI's trusted local SSL certificate setup. Certificate trust is a machine-level change;
the scaffold does not install a certificate automatically.

Enable Add-on Development in Adobe Express and use
[Test your local add-on](https://www.adobe.com/go/addon-cli) to connect.
Allow Express local-network access if Chrome prompts for it.
The host SDK is not available on an ordinary standalone browser page.

```sh
npm run package
```

Produces `dist.zip` for private distribution. The manifest is at the ZIP root.
Generated output, private environment files, certificates, and HAR captures are ignored.
Local screenshots, internal planning/setup documents and API investigation notes
are also excluded from Git. Keep `.env.example` files placeholder-only; never
commit tokens, client secrets, encryption keys, or unredacted network captures.
See [RELEASE_NOTES.md](RELEASE_NOTES.md) for the current package's changes.

### Hidden developer tools

Click **Workfront approvals** at the top of the panel five times within two seconds
to toggle developer mode. Keyboard users can focus that heading button and press
Enter five times. Developer mode reveals **Developer connection** (manual tokens
and proxy URLs) on the connection screen and **Saved submission links and cleanup**
when saved links exist. A visible **Hide developer tools** button also turns it off.

Developer mode is off by default and resets when the panel reloads; no browser URL
parameter is required. Normal version status, recall, new-version controls, receipt
recording, and actionable errors remain available without developer mode. This is
a UI visibility setting, not an authorization or security boundary.

## Updating existing submissions (0.2.0)

With an Adobe OAuth/Bearer connection, new submissions are tracked as version groups.
The version-update section and its status-refresh button stay hidden until this
Express file has saved submissions. Unfinished-update recovery and history-loading
errors remain visible. The saved-links disclosure is also hidden when it has no content.
After a submission finishes, version status and actions appear above its confirmation
without requiring **New submission**. They remain hidden while export, upload or
approval creation is in progress.
After a version update, use **Back to home** to return to the refreshed version/status
cards and the form for a new review, including a different project. Returning home
does not export, upload or request another approval.
When saved Workfront links exist, the new-review form is collapsed under
**Create a new submission**. Expand it to choose a new project or workflow.
Documents without saved links show the form immediately.
Open **Version updates**, then **Submit new version** to review the update before uploading. The project,
format and scope remain fixed; choose **New submission** to change those. Previously
saved links require **Set up version updates for existing submissions**, with explicit
page-to-document mappings. Copied Express files do not inherit their original file's links.
SessionID developer connections retain ordinary new submissions but do not support versioning.

- The previous approval template is preselected when still available; choose another
  template before submitting if needed.
- Multi-file exports appear as one submission: one progress checklist with a
  checked file list, and one status card with each file's name, version and approval
  status. Filenames link to the individual Workfront documents.
- Pending reviews block new versions for the whole submission. **Recall all approvals**
  appears only when every file's status is known and the authenticated user can recall
  every pending approval. One confirmation lists the affected files. Single-file
  submissions retain **Recall Approval**.
- Group recall checks current membership, versions, approval identifiers and requester
  permissions before any recall, then recalls the pending approvals individually.
  Workfront has no atomic group-recall transaction: on failure, processing stops,
  every file's status is refreshed, and the partial result is shown explicitly.
  Retrying recalls only still-pending approvals; new-version submission stays blocked
  until every file is confirmed ready. Uncertain changes must be reconciled first.
  Recall never exports or uploads files.
- Existing PNG/JPG pages map by source page ID, not filename or page position.
  Added pages create documents. Removed pages are excluded from the new group but
  their Workfront files, versions and approvals are kept unless the user explicitly
  recalls the current submission before updating it. Restoring a page reuses its
  preserved document. PDF/MP4/PPTX exports remain a single document.
- The multi-page notice appears if either the current document or previous group had
  multiple pages, including when shrinking to one page.
- **Resume unfinished update** checks saved attachment outcomes and continues only
  unfinished work. It exports remaining files using current Express content, without
  uploading confirmed files again. Restore the original page set before resuming
  an interrupted multi-page image batch. An unknown write is never blindly repeated;
  unresolved attachment/approval outcomes remain blocked for investigation.

Group/operation records live in private App Builder Files storage. Express metadata
holds only source-bound group references (maximum 20; no silent eviction). Workfront
permissions are checked independently for each actual operation; a saved link is not
authorization. App-side conditional writes coordinate add-on writers, but Workfront's
recall endpoint has no documented approval-GUID conditional delete, so independent
Workfront clients cannot be made fully atomic with this add-on.

Recall compares the connector's approval `creatorId` with the exact IMS subject verified
using the Workfront Bearer token; document ownership, proxy actors and email guesses
never grant recall. Tenant acceptance must verify that identity correspondence.
New documents retain the submission ID in their description. New versions preserve
existing document descriptions; their exact submission IDs are stored in the group,
operation journal and saved receipt.

**Rollout:** deploy the updated backend before installing the new add-on ZIP. No new
secrets or Runtime actions are required. Live acceptance should cover requester recall,
another user's pending view, version increment on the same document, and added/removed
pages. Local mocked tests are not proof of the tenant connector's live behavior.

## Connect the panel

Select **Connect to Workfront** to sign in through an Adobe OAuth popup. By default,
**Remember this browser for up to 30 days** uses the OAuth Web App credential with
S256 PKCE and the new `oauth-session` backend action. Uncheck it for the original
panel-only OAuth Single Page App flow. Both check project-search and approval-template access
before entering the connected panel. These connection checks are read-only; they
do not export, upload, create documents, or create approvals.

The public client ID, approved requested scopes, organization and proxy endpoints
are deployment configuration in [src/config.ts](src/config.ts). The OAuth access token
is used for both proxy invocation and Workfront only if both read-only checks succeed.
If the proxy rejects it, the panel surfaces the error; there is no authentication bypass
or fallback to a technical account.

Adobe IMS's token endpoint blocked the observed direct browser exchange with CORS,
even though login in the SDK popup succeeded. The add-on now POSTs the code, matching
verifier and exact SDK redirect URI to:

```text
<RUNTIME_BASE_URL>/oauth-code-exchange
```

Use the deployed action URL from the backend project; `<RUNTIME_BASE_URL>` is a
placeholder for that deployment's web-action base URL.
This action must be deployed before testing login. It pins the registered client
and IMS endpoint, performs the form-encoded token request server-side, returns only
the access token/type/expiry, and does not retry code exchanges. Its separately
configured `OAUTH_ALLOWED_ORIGINS` must contain the actual iframe origin
(`https://localhost:5241` for development). It accepts no invocation token because
its purpose is to obtain one; both existing proxies still enforce authentication.

Access tokens stay in memory; they are not written to document metadata, browser
storage, source, or console logs. Remembered sign-in stores a sensitive random
session credential and its absolute expiry in Express `instance.clientStorage`
(per Express user and add-on). Treat that credential like a password: anyone who
obtains it may resume the session. Refresh tokens stay encrypted on the backend.
This is not a browser credential vault and should only be used on trusted devices.

On reopening, the panel resumes that session without a popup and verifies read-only
access again. Requests renew near-expiry access tokens without replaying uploads or
approval creation. Concurrent requests within a panel share one resume request.
Session expiry is absolute, not extended by use. Revocation, expiry, blocked storage,
or server errors are shown explicitly; there is no automatic login or token fallback.
Disconnect revokes the backend session before clearing the browser reference. Closing
the panel alone does not disconnect a remembered session. Previously issued access
tokens may remain valid until Adobe expires them; disconnect is not provider-wide
consent revocation. Use Adobe's Connected Applications page to revoke application access.

### Configure remembered sign-in

The new Web App's public client ID is configured in [src/config.ts](src/config.ts).
Its scopes are `openid profile additional_info.projectedProductContext additional_info.roles offline_access`.
Keep the existing SPA credential for panel-only sign-in.

Set these backend-only values in the ignored `.env` file of the
[App Builder proxy project](https://github.com/hardmanad/ab_expressuraproxy),
following that project's configuration instructions:

```dotenv
OAUTH_WEB_CLIENT_SECRET=your-web-app-client-secret
OAUTH_TOKEN_ENCRYPTION_KEY=your-64-character-hex-encryption-key
```

Generate the encryption key yourself in a private terminal:

```sh
node -e "console.log(require('node:crypto').randomBytes(32).toString('hex'))"
```

Do not paste either value into chat, commit them, replace the workspace `.env`, or
put them in this frontend project. The backend deploy maps them to encrypted Runtime
default parameters, not generated public configuration. Deploy the new `oauth-session`
action before testing remembered sign-in; the add-on never deploys it automatically.
See the backend project's README for deployment, encryption-key rotation, storage
retention, and Runtime activation-access restrictions.

Register both SDK redirect URIs on the new Web App credential, using the same
known-working Console default URL and comma-separated redirect pattern below.
No new frontend callback page or client secret is needed in Express.

**Backend retention warning:** the OAuth action receives the temporary code/verifier
and returns the access token. Although application logs omit them and action logging
is disabled, Adobe Runtime activation inputs/results can retain these credentials.
Only use a trusted namespace with restricted activation-reader access and verified
retention controls. Browser memory-only handling does not eliminate backend retention.

### Developer connection

Open **Developer connection** on the connection screen and enter these values:

- Workfront hostname (must match the configured backend tenant).
- Workfront user access token.
- Workfront token type: explicitly choose Bearer or SessionID to match its acquisition.
- HTTPS Workfront REST/upload proxy URL (pre-filled with the deployed `workfront-proxy`).
- HTTPS URL of the separately deployed approval proxy action (pre-filled from
  deployment configuration; editable for other deployments).
- IMS token authenticating invocation of that action.
- IMS organization ID required by the action.

Settings and tokens are kept only in React memory. Disconnect or close the panel to
clear them. This form is a development alternative to the OAuth popup.
Never put tokens or client secrets in source code, the manifest, or build-time variables.
Use only a trusted proxy: it receives your Workfront token.
Both actions' server-configured tenants must match the Workfront hostname in the panel.
The hostname is used for Workfront document links, not browser API requests.
The token-type selection controls REST/worker authentication; the existing approval
proxy still forwards the Workfront token as Bearer. Selecting SessionID here does
not add SessionID support to that separate action.

Uploads require an individual IMS invocation token with `openid` for verified staging
ownership, in addition to the validator's `read_organizations` requirement. A token
that permits REST calls alone may not permit storage operations.

Using connection settings does not imply the APIs have already authenticated them.
Project search and template retrieval make the actual authenticated requests.

### Panel-only sign-in registration

The user experience is **Connect to Workfront** -> Adobe login and consent
popup -> connected panel. Express supports that popup through
[`app.oauth.authorize()`](https://developer.adobe.com/express/add-ons/docs/references/addonsdk/app-oauth),
using Authorization Code with PKCE. The popup authenticates separately from the Express
host; it does not read or reuse Express's private login token.

Register **User Authentication**, not Server-to-Server
authentication, in Adobe Developer Console with the **Adobe Workfront** API and access
to the intended Workfront instance. For a secretless, in-memory first version, select
**OAuth Single Page App**, if offered for that API. Register both Express redirect URIs:

- `https://express.adobe.com/static/oauth-redirect.html`
- `https://new.express.adobe.com/static/oauth-redirect.html`

The Developer Console fields use a default URL and a comma-separated URL pattern:

```text
Default redirect URI:
https://express.adobe.com/static/oauth-redirect.html

Redirect URI pattern (one line, no spaces):
https://express\.adobe\.com/static/oauth-redirect\.html,https://new\.express\.adobe\.com/static/oauth-redirect\.html
```

The comma-separated form was confirmed to save in Developer Console; do not replace
it with an arbitrary anchored/optional-group regex.

Use the exact redirect URI returned by the Express SDK when exchanging the code.
The deployment configuration will need the public client ID, the allowed scopes
shown on that credential, and the intended IMS organization. The current actions
require `openid` and `read_organizations` in addition to the authorized Workfront
scopes. Do not guess Workfront scope names or put a client secret in the panel.
The registration's allowed redirect patterns must be narrowly scoped to the two
redirect pages, not entire Adobe domains.

The manifest allows `ims-na1.adobelogin.com` for the SDK popup. A fresh S256 PKCE
verifier is generated per attempt, and only either exact SDK redirect page is accepted
before token exchange. The SDK manages the popup's state/callback correlation.

The registered credential lists `profile`, `additional_info.projectedProductContext`,
`offline_access`, `openid`, and `additional_info.roles`. The panel-only SPA flow requests
all of those except `offline_access`; it does not request refresh tokens or unapproved
`read_organizations` scope. The current Adobe shared proxy validator requires
`read_organizations`. The granted token's actual permissions are checked through the
proxies, not inferred from the Console's scope list. If the read-only connection check
is denied, resolve the registration's scope/organization access or deliberately update
the proxy's authenticated organization-validation design before testing submission.
Do not disable authentication to accommodate a token with insufficient access.

Adobe does **not** issue refresh tokens to OAuth Single Page App credentials; users
must sign in again when their access token expires. Remembered sign-in instead uses
the new **OAuth Web App** credential and separate `oauth-session` service described
above, with server-only secrets, encrypted refresh-token storage, organization/user
binding, expiry and revocation. It is not an operation on the generic REST proxy.

The popup and read-only checks are implemented and covered with mocked tests. The
live registration's login, scopes, organization binding and Workfront connector access
still need an end-to-end test in Express; local mocks do not prove those permissions.
The developer form remains available for testing. See the [Adobe authentication implementation guide](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/implementation).
Do not create a legacy Workfront-native OAuth app: Adobe disabled new registrations
on November 1, 2026 and retires that service February 1, 2027
([migration notice](https://experienceleague.adobe.com/en/docs/workfront/using/administration-and-setup/configure-integrations/migrate-oauth2-to-developer-console)).

## User flow

1. Type at least two characters and select a Workfront project. Search uses
   `name_Mod=cicontains` for case-insensitive partial-name matches and
   `esmID_Mod=notnull` to include only ESM projects compatible with this integration.
   Results are limited to 20 alphabetical matches; refine the name to find the
   intended project.
2. Select a Unified Approval template visible to the authenticated user. These are
   document approval templates, not Workfront project status approval processes.
3. Choose Current page or Entire document and an export format. For video documents,
   both dropdowns are disabled and fixed to Entire document and MP4.
4. Submit for Approval.

One checklist per submission covers validation, Express export, Workfront upload and approval
creation, with a Frame.io synchronization step only if Workfront requires it.
All files are uploaded and their attachments confirmed before any approval is
requested. Uploaded files stay checked while approvals are created in a second pass.
An upload failure stops the batch without starting approvals; version-group recovery
uploads only missing files before continuing approval creation.
After approval succeeds, that temporary step is hidden so both first uploads and
new versions show the same four completed steps.
For multi-file exports, uploads appear as checked filename rows inside that single
checklist, with a total count of approvals created. Per-file failures and uncertain
outcomes remain explicit; partial completion is never shown as group success.
Within the checklist, only the active step has an indeterminate Adobe
Spectrum progress circle. Completed steps have green checkmarks; pending steps
have waiting icons. A stopped or uncertain step remains visibly identified without
checking off later steps. The Workfront link appears once, inside the completed
upload step. Previous-submission cards are hidden while the current checklist is
open, including after an error, and return after **New submission** or disconnect.
Network and document-loading waits also show a Spectrum spinner with a description
of the current operation, including loading version details, refreshing statuses,
searching projects, fetching templates, connecting/disconnecting, and saving progress.
Opening **Submit new version** shows loading feedback immediately while file details
and templates are fetched; it does not display an unexplained empty card.

### Shared submission receipts

The Document Sandbox saves a compact receipt on `editor.documentRoot.addOnData`
under `workfrontApprovals.v1` immediately after each confirmed Workfront document
attachment, even if a later approval step fails. It records document/version IDs,
the Workfront hostname, filename, export scope/format, and timestamp, never tokens.
Every collaborator using this same add-on identity on the same saved Express file
can see its **Previous submissions** links before connecting. Live approval status
requires that viewer's own Workfront access and is fetched when the list loads or
**Refresh status** is selected, not inferred from a saved success flag.
The current status is shown directly below each filename, in matching-size bold text.

Receipts describe exported snapshots. Later Express edits do not update those
exports or approvals. A receipt is bound to the Express cloud document ID; inherited
metadata in a duplicated file is flagged and not presented as that copy's submission.
Submitted Workfront versions that are no longer current are explicitly identified.
Reading status never grants additional Workfront access.

Express allows 3 KB and 20 metadata keys per node. The receipt collection retains
the newest entries that fit the root's remaining quota and reports how many older
receipts were omitted. It is not a complete audit log. Each write re-reads current
metadata synchronously in the sandbox; there is no promised distributed transaction
across simultaneous collaborators, and document undo may also affect metadata.
Malformed/unsupported metadata is not overwritten. If a post-upload metadata write
fails, the UI retains the Workfront link and shows a warning; the file and approval
are not re-created to repair metadata.

Existing submissions made before this feature cannot be discovered from metadata
automatically. Restart the local development server after the webpack entry change,
then Refresh in Express's Add-on Development panel so `sandbox.js` is registered.

### Deleted Workfront documents and saved links

The add-on does **not** treat a status 404, an empty result, a connector error, or
the original uploader's access as proof of deletion. Another viewer may simply lack
Workfront permissions. Such links are kept with an unavailable/access message;
expandable receipt diagnostics are available in developer mode. Other
connection/service errors remain explicit.

Automatic cleanup requires the separate App Builder backend's optional
`workfront-delete-events` receiver and two administrator-managed Workfront event
subscriptions: **Document / DELETE** and **Document Version / DELETE**.
See the backend
[setup instructions](https://github.com/hardmanad/ab_expressuraproxy#deletion-confirmed-shared-link-cleanup-optional).
This first implementation is pinned to one Workfront instance and IMS organization;
it does not automatically onboard organizations or register subscriptions at sign-in.
No new frontend token or secret is needed.

Authenticated, customer-matched events create durable deletion proofs. Files storage
retains hashed object IDs and source event timestamps, not document contents or the
full event. A document proof matches all saved versions of that document; a version
proof matches only that saved version. There is no separate enrollment registry:
the receiver can record deletions of other Workfront documents, but the panel only
matches proofs against the current Express file's saved receipts.
It also checks version-group file links, including links whose receipts no longer
fit in Express metadata. Lookups are batched within the API's 20-pair limit.

When the add-on opens, reconnects, or **Refresh status** is selected, it checks these
proofs before reading approval status and removes only matching metadata. It rechecks
the Express file/root and re-reads current metadata before writing, preserving other
links and unrelated metadata. A closed file is not edited by the webhook.
Cleanup runs even with developer mode off; only its technical controls are hidden.
Confirmed-deleted files are removed from completed version groups using revision-checked
writes. Surviving and non-deleted excluded files remain linked. If no files remain,
the group's Express reference is removed and the new-submission form remains, without
an empty version section. Backend group archives and operation journals are retained.
Unfinished updates, including uncertain uploads or approval writes, are never
automatically detached. Reload the add-on after updating to register the new sandbox API.

If cleanup is disabled, links are kept. Unavailable checks, revision conflicts, or
read-only Express metadata produce an explicit error and preserve unreconciled links;
ordinary approval reads still work.

In developer mode, each receipt also has **Remove saved link**, with inline **Remove for everyone**
confirmation. This edits the shared Express file for all collaborators, does not
delete Workfront content or cancel approvals, and works without Workfront sign-in
when the viewer can edit the Express metadata.

Previously missed deletions cannot be inferred safely; use explicit link removal.
Delivery is not continuous polling: refresh/reopen after webhook delivery.
Deletion proofs currently have no automatic expiry, so files opened much later can
still be cleaned. Restored Workfront documents do not clear old proofs automatically;
do not enable this cleanup for a workflow requiring automatic restoration of the
relationship. Removing a link is not a permanent audit trail, and Express undo or
another collaborator's changes can restore metadata.

The workflow validates the template before export, uses export intent (never preview
intent), uploads each rendition with the public Workfront API, gets its document-version
ID, and confirms all attachments before requesting approvals through the proxy. Frame.io synchronization
is awaited only after an explicit Workfront readiness rejection.

PNG/JPG whole-document exports can produce multiple files. Each gets its own attachment
and approval; the UI groups them as one submission, but the backend approval
operations are separate and non-atomic. Files are processed
serially in two stages: all uploads first, then all approvals. The batch stops at
the first failure. Confirmed uploads and completed approvals are retained for recovery;
uncertain writes must be reconciled before they can be retried.

The SDK has no general endpoint mirroring every option in Express's Download menu.
The scaffold offers SDK-supported PNG, JPG, and PDF, plus PPTX for whole presentation
documents. If any page has video, audio, animation, or other temporal content, the
entire document must be exported as MP4; image and single-page exports are not offered.
Refresh after changing pages/content. Capabilities, video restrictions and export
permission are checked again when submitting.
The host may still reject an export due to premium content, content-specific limitations,
or permissions. Such errors are surfaced without an upload.

## Integration boundaries

| Component | Purpose |
| --- | --- |
| [src/components/](src/components/) | Theme-aware panel, connection form, keyboard-accessible project type-ahead |
| [src/services/express.ts](src/services/express.ts) | Express metadata, export capabilities, renditions |
| [src/services/workfront.ts](src/services/workfront.ts) | Generic Workfront proxy requests, staged uploads, worker polling, DOCU creation |
| [src/services/proxy.ts](src/services/proxy.ts) | Shared authenticated JSON transport for both actions |
| [src/services/approval-proxy.ts](src/services/approval-proxy.ts) | Typed approval action client |
| [src/contracts/approvals.ts](src/contracts/approvals.ts) | Runtime validation of the proxy contract |
| [src/contracts/uploads.ts](src/contracts/uploads.ts) | Validated write capabilities and correlated upload-job responses |
| [src/workflows/approval-paths.ts](src/workflows/approval-paths.ts) | Stable per-submission IDs, dependencies, and trigger mapping |
| [src/workflows/submit.ts](src/workflows/submit.ts) | Serial upload, approval creation, conditional readiness polling, per-file outcomes |
| [tests/](tests/) | Mocked contract and workflow tests; no real uploads or approvals |

Spectrum Web Components provide the Express theme and buttons. The scaffold's form
fields use labeled native controls with explicit light/dark styling and keyboard support.
Connection settings are validated and handled in JavaScript without native form
submission, which the Express iframe sandbox blocks.

### Workfront REST/upload proxy

All Workfront REST requests now go through:

```text
<RUNTIME_BASE_URL>/workfront-proxy
```

Use the backend's deployed action URL, configured in [src/config.ts](src/config.ts).

Project search uses POST JSON `searchEsmProjects` with an explicit token type and
partial project name. Only projects using ESM storage appear, as required for the
Frame.io integration. The proxy uses `esmID_Mod=notnull` in API v22.0 `PROJ/search`,
returning up to 20 alphabetical ESM matches. `storageMode` is not searchable;
filtering happens directly in Workfront using the non-null ESM ID, without
local filtering or extra pagination. Failed searches surface errors;
there is no unrestricted fallback. **Rebuild and redeploy the Workfront
proxy before using this updated picker.**

DOCU creation, version lookup and connection verification continue using POST JSON
`apiRequest` with an explicit upstream method, relative resource path, query and
parameter body. Those operations and uploads retain the configured API version
(v21.0); only ESM project search uses v22.0. Connection verification does not
require an ESM project to exist. The proxy pins the Workfront tenant and API
versions. The browser never fetches the tenant's API directly; Workfront CORS is
not required.

Uploads follow the implemented staging contract:

1. `prepareUpload` with a stable per-file submission UUID, name, size and MIME type.
2. PUT the raw exported Blob to the returned HTTPS storage URL, with exactly its
   `Content-Type` and `x-ms-blob-type: BlockBlob` headers; require HTTP 201.
3. `finishUpload` once, with a stable transfer UUID and explicit Workfront token type.
4. Poll `getUploadStatus` every two seconds for at most twelve minutes, with bounded
   individual requests. Only a correlated completed job with a confirmed handle
   permits DOCU creation.
5. POST `apiRequest` for DOCU creation with `body.updates`, then read its version.

Exported filenames keep the Express document title (sanitized for filenames) and
the chosen extension, without a submission-ID suffix. Multi-file exports retain
numbered suffixes to distinguish pages. The Workfront document description reads
`Submitted from Adobe Express using Workfront Approvals. Submission ID: <UUID>`.
This is the full per-file submission ID used in staging records, approval requests,
and the saved Express receipt, not an export-batch ID. It supports troubleshooting
but is not an automatic reconciliation or duplicate-prevention mechanism.
Existing Workfront document names and descriptions are not rewritten when adding versions.

Only the proxy receives IMS/Workfront credentials. The storage PUT carries neither
token and never sends cookies. The action and storage endpoint must each permit
the actual add-on iframe origin. Staging controls do not receive the Workfront token;
REST requests and `finishUpload` do.

There are no automatic write, storage PUT, capability-refresh or dispatch retries.
If dispatch returns a known job ID with an uncertain/in-progress dispatch error,
the client polls that job without issuing finish again. Otherwise it preserves
submission/transfer/allocation IDs for reconciliation and stops. A failed status
request after dispatch is treated as an uncertain transfer, not permission to reupload.

A `STORAGE_BUSY` response during `prepareUpload` means file transfer has not yet
started. Server-side staging metadata must use the Files internal/direct Azure
endpoint for fresh reads and conditional ETag writes, not the external front door.
The backend includes that fix; deploy the updated actions before retesting.
An allocation may still have reserved staging space before preparation failed;
leave it to the existing targeted cleanup rather than clearing shared metadata.

The current action's initial deployment policy allows 100 MiB files and PNG/JPEG,
WebP, MP4 and PDF. This is not a Workfront maximum. PPTX can be offered by Express,
but staging rejects it unless the action's supported-content-type policy is updated.
Proxy preparation errors are shown before sending file bytes.
The client relies on the proxy's scheduled staging cleanup/retention policy rather
than immediately deleting objects while write capabilities or workers remain active.
Expired capabilities fail explicitly; the client does not silently allocate another file.

**Credential-retention warning:** the private upload worker receives the Workfront
token as a Runtime invocation input. The proxy does not store it in staging metadata,
but Runtime activation/input diagnostics may retain it; Adobe documents a seven-day
activation TTL. Namespace administrators/activation readers must be trusted, and
deployment access/retention controls must be verified before using real user tokens.
This is distinct from the frontend's memory-only access-token handling and the
sensitive browser session credential used for remembered sign-in.

### Approval proxy

The action contract and deployment instructions are maintained in the
[App Builder proxy repository](https://github.com/hardmanad/ab_expressuraproxy).
The add-on does not contact the internal approval connector directly.

All action requests are JSON POSTs with:

```text
Authorization: Bearer <action-invocation IMS token>
x-gw-ims-org-id: <IMS organization ID>
X-Workfront-Access-Token: <Workfront user token>
Content-Type: application/json
```

Operations: `listTemplates`, `getTemplate`, `getApproval`, `createApproval`.
The action must allow the add-on iframe origin and these headers in its CORS policy.
It must also authenticate invocation independently of the forwarded Workfront token.
The public Adobe approval gateway's technical-account authentication and the observed
Workfront-hosted user-token connector are distinct; the action controls that upstream
boundary as described in the prompt.

Template paths, deadlines, dependencies, and supported triggers are preserved. A
multi-stage template without explicit ordering is rejected rather than guessed.
Team participants are rejected for this Frame.io flow; expand them to users in an
approved workflow before applying such a template. Unsupported path, stage, dependency,
and trigger fields fail contract validation rather than being silently dropped.

## Failure handling and live verification

Document attachment and approval creation are not atomic. Uploaded documents remain
in Workfront if a subsequent step fails. A write with an uncertain result is not retried.
Successful submissions show a concise receipt, approval status and document link,
without internal identifiers or the disabled submission form. For failed or uncertain
items, reconciliation IDs are available in a collapsed **Technical details** disclosure.
Starting a new submission creates new files; first reconcile failed or
uncertain work in Workfront. Closing/disconnecting clears the panel's in-memory results.
Saved document receipts retain links and allow status checks, but not the full
in-memory workflow needed to resume a submission after the panel closes.
Uncertain writes are never automatically retried.

Document creation has a 30-second backend Workfront deadline, with a separate
60-second browser request deadline to allow proxy overhead and error delivery.
Other proxy calls retain their existing deadlines. A document-creation timeout
still requires reconciliation: the file may already be attached, and the add-on
will not repeat the write or create an approval without confirmed document IDs.

After every upload is confirmed, approval creation is attempted without an upfront
Frame.io readiness wait, even when Workfront reports
`frameSyncStatus` as `null` or `false`. The proxy still checks current-version
identity, existing approvals, asset context and edit/license access before writing,
and confirms the approval with a subsequent read.

Only an explicit upstream `FRAME_ASSET_NOT_READY` rejection (HTTP 400/409,
without a reconciliation requirement) enables the "Wait for Frame.io synchronization"
step. This step does not create a Frame.io review. It polls Workfront's approval
context until `frameSyncStatus` is `true`, then retries the same approval request.
Checks/retries pause for 2.5 seconds within a shared two-minute fallback window,
with a separate bounded timeout on each request. Repeated readiness rejections
share that deadline, even if the context already reports `true`.

Version groups use **Resume unfinished update** for persisted recovery, including
approval retries, so their saved operation guards are never bypassed.
For unversioned developer submissions, after a confirmed conditional readiness timeout,
**Continue approval** retries approval creation on that same uploaded document version
and then continues the other already-uploaded files, waiting again only if Workfront
explicitly requires it. It does not export, upload, or create another document.
This option requires every upload to be confirmed and every remaining approval to be
unstarted or stopped at that known no-approval-created timeout in the current panel.
It is never offered after an uncertain upload/approval write.
If synchronization remains unconfirmed, check the Workfront/Frame.io integration;
starting a new submission is not a synchronization repair. The last readiness flag
and stopped step are included in collapsed technical details.

A successful creation response means an approval exists;
it does not independently confirm email delivery or that reviewers have opened it.

Before calling this integration complete, verify:

- Local HTTPS sideloading and both Express themes.
- Both actions' CORS and direct storage PUT from the actual add-on iframe.
- Action authentication, staging ownership scopes, response shapes and private worker deployment.
- Public uploads create Adobe cloud storage assets in the selected project.
- PNG/JPG, multi-page PDF, applicable MP4 exports, and PPTX only after enabling its staging MIME type.
- Template dependencies, participants, deadlines, and Frame.io readiness.
- Approval creation before Frame.io readiness, followed by workflow visibility in
  Frame.io; explicit readiness rejection fallback if the tenant requires it.
- Expired tokens, permission denial, partial batch failure, and uncertain write outcomes.

Adobe's generated CLI dependency tree currently reports development-tool audit
findings. Production dependencies are checked separately; do not apply forced major
dependency upgrades without validating compatibility with Adobe's tooling.

## References

- [Adobe Express development tools](https://developer.adobe.com/express/add-ons/docs/guides/getting-started/local-development/dev-tooling)
- [Express document/export API](https://developer.adobe.com/express/add-ons/docs/references/addonsdk/app-document)
- [Workfront public file upload](https://experienceleague.adobe.com/en/docs/workfront/using/adobe-workfront-api/api-notes/uploading-files-api)
- [Unified Approvals API](https://developer.adobe.com/workfront-apis/api/approvals/unified-approvals)
