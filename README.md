# Workfront Approvals for Adobe Express

Export an Adobe Express design to a Workfront project and submit the exported
files for Unified Review and Approval with Frame.io. The add-on also supports
saved submission links, new document versions, and authorized approval recall.

**This repository is the frontend, not a standalone integration.** It contains
the Express panel and Document Sandbox. A separately deployed
[App Builder backend](https://github.com/hardmanad/ab_expressuraproxy) handles
authentication, Workfront requests, uploads, approvals, and tenant data.
Building or uploading the add-on does **not** deploy that backend.

The multi-tenant experience is a **private pilot**, not a production-ready public
Marketplace service. Installing the add-on does not grant Adobe OAuth access,
Workfront permissions, or Frame.io/URA entitlements. Start with test content.
See [Release notes](RELEASE_NOTES.md) for package changes.

## Start here

Follow these steps in order:

1. [Gather prerequisites and choose a service mode](#1-prerequisites-and-service-mode).
2. [Prepare the backend and OAuth credentials](#2-prepare-the-backend-and-oauth).
3. [Install and configure this frontend](#3-install-and-configure-the-frontend).
4. [Run locally and load the add-on in Express](#4-run-locally-in-adobe-express).
5. [Connect Workfront and make a test submission](#5-connect-and-submit).

Already have a publisher-provided private installation link? You do not need
Node.js or a local backend deployment. Install that link, open an Express
document, and follow [Connect and submit](#5-connect-and-submit) using the
service mode supplied by the publisher.

## 1. Prerequisites and service mode

For local development, you need:

- Git, **Node.js 24 LTS**, and npm. [.nvmrc](.nvmrc) selects Node 24;
  [nvm](https://github.com/nvm-sh/nvm) is optional.
- An Adobe Express account with Add-on Development enabled.
- Access to a compatible deployed backend, or access and deployment permissions
  for the [backend repository](https://github.com/hardmanad/ab_expressuraproxy).
  If that repository is private, obtain access from its owner first.
- Adobe Developer Console user-authentication credentials configured for the
  intended Workfront access, or the public configuration of an existing
  publisher deployment.
- A Workfront instance with ESM-backed projects, the required Frame.io/Unified
  Approval integration, an accessible document approval template, and permission
  to upload documents and request approvals.
- A **Workfront System Administrator** for first-time setup in either mode.
  Ordinary users can connect after their instance is configured.

Choose the frontend mode to match the backend:

| Mode | Use it for | Connection screen |
| --- | --- | --- |
| `singleTenant` | A fresh customer-owned deployment pinned to one Workfront instance | **Sign in to Workfront**, no hostname input; separate administrator setup |
| `multiTenant` | The private pilot with administrator-registered customer instances | Workfront customer subdomain and **Sign in to registered instance** |

Set `EXPRESS_ADDON_SERVICE_MODE` in the frontend and `SERVICE_MODE` in the backend
to the same explicit value. Builds require both the mode and public workspace values.
The workspace name does not select the mode, and the panel never guesses or
falls back to the other authentication flow.

## 2. Prepare the backend and OAuth

If a publisher already operates the backend, ask for its public frontend
configuration and confirm that it allows your development origin. Otherwise,
follow the [backend README](https://github.com/hardmanad/ab_expressuraproxy)
to configure and deploy it before continuing. Backend Runtime actions use
Node.js 22; this frontend uses Node.js 24.

### OAuth registration

Use **User Authentication** with the **Adobe Workfront** API in Adobe Developer
Console, not Server-to-Server authentication or a legacy Workfront-native OAuth
app. The integration uses two credentials:

| Credential | Purpose |
| --- | --- |
| OAuth Single Page App (SPA) | Panel-only sign-in and fresh administrator authorization |
| OAuth Web App | Remembered sign-in, with refresh tokens encrypted on the backend |

Register both Express SDK redirect URIs on both credentials:

```text
https://express.adobe.com/static/oauth-redirect.html
https://new.express.adobe.com/static/oauth-redirect.html
```

For the Console's default URL and comma-separated pattern fields, use:

```text
Default redirect URI:
https://express.adobe.com/static/oauth-redirect.html

Redirect URI pattern (one line, no spaces):
https://express\.adobe\.com/static/oauth-redirect\.html,https://new\.express\.adobe\.com/static/oauth-redirect\.html
```

The SPA flow requests `openid profile additional_info.projectedProductContext
additional_info.roles`; remembered Web App sign-in also requests `offline_access`.
These scopes are defined in the frontend, not configured through its environment
variables. Match the approved credentials and backend authorization requirements;
do not guess additional scopes or disable authentication to make sign-in pass.
Both modes verify the individual's Workfront customer and organization binding.
The backend uses a separate service credential for Database access, never for
Workfront mutations. That credential and all of its secrets stay backend-only.

Keep the Web App client secret, token-encryption key, Runtime keys, and all other
secrets **only on the backend**, following its README. Never copy a backend
environment file or Developer Console workspace export into this repository.

### Backend readiness checklist

Before starting the panel, confirm:

- The compatible `workfront-proxy`, `approval-proxy`, `oauth-code-exchange`,
  `oauth-session`, private upload worker, Database recovery and deletion-event
  services are deployed. Both profiles use connection-scoped Database tracking
  and Files for staging, configuration and encrypted sessions.
- Database has been provisioned and its required indexes explicitly verified.
- A Workfront administrator has completed installation/subscription setup.
  Self-hosted deployments block normal access until both subscriptions are confirmed.
- The backend mode and public OAuth client IDs match the frontend configuration.
- Backend `ALLOWED_ORIGINS`, `WORKFRONT_PROXY_ALLOWED_ORIGINS`, and
  `OAUTH_ALLOWED_ORIGINS` allow the exact local iframe origin:
  **`https://localhost:5241`**. Preserve other required origins.
- Upload storage CORS allows that origin and the required upload headers.
  Backend CORS alone is not sufficient for direct storage uploads.
- The backend supports the current tenant upload capabilities, including valid
  concurrency limits. An older backend may reject the current panel.

The iframe origin is **not** an OAuth redirect URI. For hosted builds, allow
their actual hosted iframe origin as well. Environment changes on your computer
do not change deployed Runtime actions: redeploy the backend when required.

## 3. Install and configure the frontend

```sh
git clone https://github.com/hardmanad/express-ura-addon.git
cd express-ura-addon
nvm install
nvm use
npm ci
cp .env.example .env
```

If you do not use nvm, install Node.js 24 LTS separately and omit the two nvm
commands. Run all remaining commands from the repository root.

Edit the new `.env` using [.env.example](.env.example) as a reference. For your
own workspace, uncomment and replace **all five public workspace values**:

```dotenv
EXPRESS_ADDON_PROXY_BASE_URL=https://your-namespace.adobeioruntime.net/api/v1/web/expressuraproxy
EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID=your-public-spa-client-id
EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID=your-public-web-client-id
EXPRESS_ADDON_IMS_ORG_ID=your-publisher-ims-organization
EXPRESS_ADDON_WORKFRONT_HOST=company.my.workfront.adobe.com
EXPRESS_ADDON_SERVICE_MODE=multiTenant
EXPRESS_ADDON_DEVTOOLS=false
```

**These are placeholders, not working credentials.** Use the values from the
selected backend workspace. Choose `singleTenant` instead if that is your
backend mode.

| Setting | What to enter |
| --- | --- |
| `EXPRESS_ADDON_PROXY_BASE_URL` | Namespaced HTTPS Runtime **package** URL, not an individual action URL; normally ends in `/api/v1/web/expressuraproxy` |
| `EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID` | Public SPA client ID |
| `EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID` | Public Web App client ID, not its secret |
| `EXPRESS_ADDON_IMS_ORG_ID` | Deployment organization ID, ending in `@AdobeOrg`; fixed customer org for self-hosted |
| `EXPRESS_ADDON_WORKFRONT_HOST` | Workfront hostname only, without `https://` or a path; required in the five-value group even for multi-tenant builds |
| `EXPRESS_ADDON_SERVICE_MODE` | Exactly `singleTenant` or `multiTenant`; explicitly required for builds |
| `EXPRESS_ADDON_DEVTOOLS` | Exactly `true` or `false`; defaults to `true`. `false` removes developer tools and disables source maps |

Important configuration behavior:

- The four public action URLs derive from the one proxy base URL.
- Builds reject missing workspace values. The checked-in
  [deployment.defaults.json](src/deployment.defaults.json) contains nonworking
  example values for tests, not a maintainer or customer deployment fallback.
- Set all five workspace values together. Partial or invalid values fail the
  build. If any of those five are exported in your shell, the shell must supply
  the entire group; it does not fill gaps from `.env`.
- Service mode is a deployment profile, not a live toggle. Select a separate App
  Builder workspace for another profile. Initialized mode/host/org/namespace
  changes are rejected. Developer-tools settings do not re-enable manual-token sign-in.
- These values are public and embedded in the build. `.env` is ignored by Git,
  but that does **not** make its frontend values secret.
- After configuration changes, restart the development server and refresh the
  add-on in Express. Repackage distribution builds; an existing ZIP is unchanged.

The backend's `npm run workspace:use` helper can populate the allowed public
values from a workspace export; see its README for usage. Do not edit
[config.ts](src/config.ts) to switch workspaces.

## 4. Run locally in Adobe Express

### Trust the local HTTPS certificate

On a new machine, run Adobe's certificate setup once:

```sh
npx @adobe/ccweb-add-on-ssl setup --hostname localhost
```

Follow its prompts. Trusting a certificate changes your machine's trust store
and may require administrator approval. Installing dependencies in this cloned
repository does not perform that setup for you.

### Build and start

```sh
npm run build
npm start
```

Leave the terminal running. The CLI serves the add-on at
**`https://localhost:5241`** and watches source changes. Stop it with Ctrl+C.
If you change the port, update the backend and storage CORS origins accordingly.

### Load the panel

1. Open [Adobe Express](https://express.adobe.com/) and create or open a test
   document.
2. Enable **Add-on Development** in Express settings, accepting the developer
   terms if prompted. In the editor, add-on testing is also available under
   **Add-ons > Your add-ons**.
3. Follow the CLI's [Test your local add-on](https://www.adobe.com/go/addon-cli)
   link, or use the matching control in Express's Add-on Development area.
4. Confirm the local-development checkbox and connect to
   `https://localhost:5241` when prompted. Allow local-network access if your
   browser requests it.
5. Open **Workfront Approvals** from the add-ons list.

**Expected result:** the Workfront connection panel appears inside Express.
Opening localhost in a standalone browser tab is not a functional app: the
Express host SDK and Document Sandbox require Express. Use the Add-on
Development **Refresh** control after a rebuild or server restart.

## 5. Connect and submit

### Multi-tenant private pilot

1. Enter only the **Workfront customer subdomain**. For
   `company.my.workfront.adobe.com`, enter `company`, not the complete hostname
   or URL. This screen supports that production hostname suffix.
2. Choose whether to **Remember this registered-instance account for up to
   30 days**. Use this only in a trusted browser.
3. Select **Sign in to registered instance** and use the Adobe account you use
   for that Workfront instance. This account can differ from your Express login.
4. If the organization is already configured, sign-in opens the submission panel.
   If it is not configured, a system administrator is directed to **Connect your
   organization**. Select **Connect organization** and complete fresh
   administrator sign-in. This registers the instance and configures its managed
   deletion subscriptions. Ordinary users instead see **Contact your
   administrator** and must wait for setup.
5. If configuration needs recovery, follow the administrator problem screen.
   **Check again** is read-only; **Repair subscriptions** requires confirmation
   and **Sign in and repair**. Do not manually recreate subscriptions after an
   uncertain setup result.

First-time organization setup changes backend registration and Workfront
subscription configuration; it does not upload Express files or create Workfront
documents. Ordinary sign-in does not start a submission.

The setup screen shows the captured hostname as text; **Change instance or
account** returns to the original sign-in screen without discarding the
subdomain. It offers no separate preflight, registration, or subscription
buttons. **Connect organization** honors the earlier Remember choice, completes
both setup steps with one fresh OAuth authorization, and connects the panel only
after setup succeeds. An interrupted attempt stays on this action for explicit
reconciliation; it does not automatically retry OAuth or subscription creation.

### Single-tenant deployment

This profile supports **fresh installations only**, not an in-place upgrade of
legacy JSON-tracking deployments. Use a new App Builder workspace with the
fixed `WORKFRONT_HOST`, `IMS_ORG_ID`, Database configuration and matching public
frontend settings. No customer enters a subdomain or grants publisher connection permission.

A Workfront system administrator first opens **Workfront administrator setup**
and selects **Sign in and set up installation**. Setup verifies the configured
customer/organization, initializes one stable Database-backed connection, and
automatically provisions both managed deletion subscriptions. Interrupted setup
must reconcile the same installation. Ordinary users cannot initialize it, and
normal access, including submission history, remains blocked until setup completes.

Then select **Sign in to Workfront** using your own Adobe account. **Remember this
browser for up to 30 days** uses the Web App credential; uncheck it for a
memory-only SPA session. Both options use the same verified connection and optimized
upload/approval pipeline. Workfront actions run as the signed-in user.

**Check panel-only sign-in** is a separate, read-only diagnostic. It does not
connect the panel, save a remembered session, or test the Web App refresh flow.
A successful Adobe identity check alone does not establish backend organization,
Workfront, or approval access.

### Tracking and self-hosted removal

Both profiles share the Database workflow engine: intents, groups, operation
claims, document locks, events and deletion evidence are independently tracked.
Files still stores staged binaries, routing/registry configuration and encrypted
OAuth sessions. Database tracking does not remove live upload quotas, per-group
limits or Express document-metadata quotas. Both profiles require verified
Database tracking; the backend no longer supports legacy Files-backed tenant
tracking or migration commands. Existing tenants must already be migrated.

For self-hosted removal, a Workfront administrator prepares uninstall by removing
only this installation's managed subscriptions. The cleanup action preserves
Workfront documents/approvals and local tracking, fences new activity, and reconciles
uncertain removals instead of deleting unrelated subscriptions. The operator then
deletes the intended App Builder project/resources manually. Do not delete the
project first and leave Workfront sending notifications to a missing endpoint.
Project deletion is not a promise of immediate erasure of all retained platform data;
follow the backend's resource-deletion and retention guidance.

### Make your first submission

Use a design and Workfront project you intend to modify:

1. Type at least two characters of a project name and select an accessible
   **ESM-backed** project. Search returns up to 20 alphabetical matches; refine
   the name if needed.
2. Select an **Approval template**. This is a document approval template, not a
   project status approval process.
3. Choose **Current page** or **Entire document** and an available export format.
   PNG, JPG, and PDF availability depends on the document; PPTX also requires
   backend MIME-type support. Temporal content requires whole-document MP4.
   The backend's advertised file types and size limits also apply.
4. Select **Submit for approval**. This is the step that exports content,
   uploads files, attaches Workfront documents, and requests approvals.
5. Wait for the checklist to finish, then open the Workfront document links.
   Verify the files are in the intended project and the approval/review is visible
   in Workfront and Frame.io.

Whole-document PNG/JPG exports can create multiple files. Each gets its own
document and approval, displayed together as one submission. Connection-scoped uploads and
approvals can overlap; a partial result is not reported as group success.
The checklist distinguishes validation, Express export (including video rendering),
upload, and approval creation. Post-export submission preparation is included in
the active **Upload to Workfront** step. Frame.io synchronization is awaited only when
Workfront explicitly requires it.

**If something fails, do not immediately submit again.** Attachments and approvals
are separate writes: an uploaded file can remain in Workfront even if its approval
fails. Keep the error's request/reference IDs, refresh status, and use
**Resume unfinished update** when offered. An unknown write outcome must be
reconciled before another attempt; a new submission can create duplicate files.
Local mocked tests do not replace this end-to-end verification.

## Working with existing submissions

- **Version updates** shows saved groups and current status. Use **Submit new
  version**, review the fixed project/format/scope, then **Submit updated files
  for approval**. To change those choices, create a new submission instead.
- Pending approvals block another version for the group. **Recall Approval** or
  **Recall all approvals** requires confirmation and is available only to the
  exact current requester with the required access. Recall does not upload files.
- PNG/JPG pages map by source page ID. Added pages create documents; removed
  pages leave their existing Workfront content intact. Aggregate exports update
  their existing document.
- Version labels use the ESM version index. Missing/invalid values show
  **Not reported**; refresh after ESM synchronization if a new version appears
  stale.
- **Back to home** returns to the refreshed history and new-submission form
  without uploading anything. With saved links, expand **Create a new
  submission** to start a different review.
- Saved links are shared through Express document metadata for collaborators
  using the same add-on identity. Live status and actions still require each
  viewer's own Workfront access. Copied Express documents do not inherit valid
  submission ownership.
- Metadata is compact and quota-limited, not a complete audit log. A metadata-save
  warning does not mean the Workfront attachment failed; do not re-upload merely
  to repair its saved link.

### Deleted documents and previous registrations

An unavailable document or HTTP 404 is not proof of deletion; access may have
changed. Current-connection metadata remains unless an authenticated deletion
notification supports explicit review and confirmation. Webhooks do not edit
closed Express files.

Previous-connection document cards offer **Forget previous document link** with
explicit confirmation. This removes that document's old links from shared Express
metadata for all collaborators, not its Workfront documents or approvals. Current
and other document links are preserved. Affected multi-document bundles lose their
recovery snapshots rather than becoming partially reconnectable; ambiguous legacy
recovery markers are cleared only when no links to that old connection remain.

After tenant deletion and re-registration, previous associations are not
automatically reassigned. Where a complete recovery snapshot exists, use
**Review and reconnect bundle**, verify the source-page mappings, and confirm
**Reconnect entire bundle**. All members must pass verification. This restores
tracking without uploading files or creating approvals. Older/incomplete
snapshots, missing receipts, changed versions, or inaccessible members block
recovery rather than guessing.

### Remembered sessions and organization removal

Access tokens stay in memory; remembered sign-in saves a sensitive session
credential in Express client storage. Refresh tokens remain encrypted on the
backend. Remembered accounts reconnect automatically until their absolute expiry.
Closing the panel does not disconnect them. Expand the Workfront connection
footer and choose **Disconnect** to revoke the saved session and clear its browser
reference. This is not provider-wide Adobe consent revocation.

A disabled organization's administrator can explicitly request removal of
publisher-held add-on metadata after fresh authorization and confirmation.
Accepted background scheduling is not completed physical cleanup. The backend's
private deletion worker and timer must be deployed for its 24-hour removal target.
Workfront/Frame.io content and existing Express references are preserved.
Confirmed account deletion clears that instance's browser selection; other saved
accounts are preserved. Re-registration remains blocked until backend cleanup
releases the old connection.

## Troubleshooting

| Symptom | What to check |
| --- | --- |
| Build rejects deployment variables | Replace all five placeholders; remove partial shell overrides. Check exact service-mode/developer-tools values. |
| Express cannot reach localhost | Keep `npm start` running, complete certificate trust, enable Add-on Development, and allow browser local-network access. |
| Panel appears outside Express but does not work | Load it through Express's local add-on connection; the host SDK is not available standalone. |
| Wrong connection screen or backend rejects the mode | Match frontend `EXPRESS_ADDON_SERVICE_MODE` to backend `SERVICE_MODE`, redeploy/restart as appropriate, then refresh Express. |
| OAuth popup blocked | Allow popups for Adobe Express, then start sign-in again from the panel. Manually opening the blocked popup does not resume the failed attempt. |
| Popup says successful, but connection fails | OAuth completion is not Workfront authorization. Check client IDs, exact redirects, backend mode, organization/customer access, and the displayed error/request ID. |
| `WORKFRONT_HOST_NOT_FOUND` during connection | Check the customer subdomain spelling. The requested Workfront hostname did not resolve. Start a fresh sign-in after correcting it; changing between `express.adobe.com` and `new.express.adobe.com` does not require re-registering the customer. |
| CORS failure during sign-in or upload | Check the actual iframe origin against deployed action CORS and storage CORS, not just local environment files. |
| No matching projects or templates | Search only returns accessible ESM projects. Check the user's project permissions and document approval template access. |
| Administrator configuration warning | Have a Workfront System Administrator sign in and follow the recovery controls. Ordinary users cannot repair subscriptions. |
| Upload or approval outcome is uncertain | Keep technical references, refresh/reconcile existing operations, and resume only when offered. Do not blindly retry or start a replacement submission. |
| New settings do not take effect | Restart the dev server and refresh Express, or rebuild and upload a new package. Deploy backend changes separately. |

Do not share tokens, client secrets, OAuth responses, signed storage URLs, or
unredacted HAR/network captures when reporting problems. Runtime activation
inputs/results may retain credentials even when application logs omit them;
restrict backend activation-reader access and verify retention controls.

## Development reference

### Commands

| Command | Purpose |
| --- | --- |
| `npm ci` | Install the locked dependencies |
| `npm run typecheck` | TypeScript checks without emitting files |
| `npm test` | Run mocked unit, contract, component, and workflow tests; no live Workfront writes |
| `npm run build` | Typecheck and build the panel and Document Sandbox into `dist/` |
| `npm start` | Serve/watch the add-on locally over HTTPS |
| `npm run package` | Typecheck, build, and create `dist.zip` |
| `npm run clean` | Clean generated build output |

TypeScript stays on 5.9 for compatibility with the scaffold's `ts-loader` compiler
API. No separate frontend lint script is defined.

### Developer tools

Both profiles use individual OAuth. Manual tokens, SessionID connections and
hostname/proxy overrides are not supported connection screens, even in developer
builds. For distribution, set `EXPRESS_ADDON_DEVTOOLS=false` to disable source maps.
The read-only sign-in diagnostic remains separate from normal sign-in and setup.

### Timing diagnostics

In the add-on iframe's developer console, enable **Verbose** and **Preserve log**,
clear old entries, and reproduce the operation. Structured `performance.timing`
records are emitted through `console.debug`, including with developer tools
disabled in the build.

Timings cover validation, export, upload, polling, proxy/session access, progress
saves, receipts, and approvals. Use `submissionId` and response `requestId` to
correlate with matching backend instrumentation; additional group/job/operation
IDs may be available. Nested and concurrent spans overlap: do not sum them as
wall time. Logs allowlist identifiers/counts/timings, not filenames, content,
credentials, signed URLs, or error messages. Browser logs are not automatically
forwarded to New Relic by Runtime log forwarding.

Connection failures are backend events, not browser-only timing records. The
updated backend emits credential-safe `request.failed` records at error level
with the same request ID shown in the panel, including nested session identity
checks. Deploy the backend's updated OAuth actions and nonzero Runtime log
limits; verify New Relic forwarding and ingestion filters for that namespace.
Earlier OAuth actions used `logs: 0`, so those application logs are unavailable.

Upload concurrency and optional worker attachment/inline upload paths are
advertised by the backend, not guessed by the browser. Tune backend
`WORKFRONT_UPLOAD_CONCURRENCY_PER_USER` and
`WORKFRONT_UPLOAD_CONCURRENCY_PER_TENANT` there and redeploy. Inline eligibility
applies to the complete base64-encoded JSON request size, not raw file size.
Unknown outcomes do not fall back to another upload/attachment path.

### Code map

| Location | Responsibility |
| --- | --- |
| [src/components/](src/components/) | Panel, connection, submission, history, and recovery UI |
| [src/services/](src/services/) | Express SDK, OAuth/session handling, and backend clients |
| [src/workflows/](src/workflows/) | Submission, versioning, recall, and reconnection orchestration |
| [src/contracts/](src/contracts/) | Runtime-validated backend contracts |
| [src/sandbox.ts](src/sandbox.ts) | Shared Express receipts and version-group references |
| [src/manifest.json](src/manifest.json) | Add-on identity, version, entry points, and permissions |
| [deployment.config.js](deployment.config.js) | Public deployment configuration validation |
| [webpack.config.js](webpack.config.js) | Environment loading, build-time injection, and bundling |
| [tests/](tests/) | Mocked behavior and contract tests |

The panel does not call Workfront or its approval connector directly. Consult
the backend repository for API contracts, storage/worker deployment, subscription
lifecycle, secret rotation, and production-readiness requirements.

## Package and privately distribute

After local checks and a successful live test:

```sh
npm run typecheck
npm test
EXPRESS_ADDON_DEVTOOLS=false npm run package
```

This uses the workspace and service mode selected above and produces `dist.zip`
with the manifest at its root. Do not assume a checked-in or previously generated
ZIP matches your current configuration.

1. Deploy the compatible backend first, preferably while no submissions/uploads
   are active.
2. In Express **Manage add-ons**, open your listing's **Private link** tab,
   upload the ZIP, add release notes and the
   [144 x 144 icon](branding/workfront-approvals-144.png), and create/copy the link.
3. Add that listing's exact hosted iframe origin, without a trailing slash, to
   the backend and upload-storage CORS configuration and deploy those changes.
4. Test the installed build with the intended administrator and ordinary-user
   accounts before sharing more widely. Verify sign-in, upload, approval,
   versioning/recall, and reopen/remembered access as applicable.

A private link does not grant external-organization OAuth/API entitlements,
restrict installation to one customer, or constitute Marketplace release approval.
External-customer certification, commercial connector support, and production
operations remain release gates. Do not publish the pilot as a production-ready
multi-tenant product.

## One maintained source tree and release handoff

Use the same revision of each repository for both profiles. Select the profile
and matching workspace settings at build/deployment time; do not maintain new
features independently on mode-named branches.

The unified implementation is staged on `multi-tenant` for review. `main` is the
intended canonical development branch after explicit release/branch approval:

1. Review and commit the intentional changes in both repositories; do not discard
   unrelated work. Record the paired frontend/backend revisions.
2. Run each repository's full offline tests and configuration/build checks for
   both profiles. Check tracked sources and generated bundles for private
   credentials, operational logs and customer/workspace exports without printing
   sensitive values. Inspect Git history separately before making repositories public.
3. Confirm branch ancestry and clean/understood worktrees. Fast-forward `main`
   when possible; otherwise use a reviewed normal merge that preserves divergent
   work. Never reset, force-push, or delete old branches to achieve convergence.
4. Use fresh test workspaces for operator-approved Database provisioning,
   administrator initialization, ordinary-user OAuth, event delivery and terminal
   subscription cleanup. Offline tests cannot certify these external services.
5. Only after separate authorization, push the reviewed revisions and perform
   deployment, packaging/distribution or repository-publication steps.

Historical mode branches and `production` remain release references until an
operator explicitly decides their disposition. Building either profile does not
move branches, deploy actions, create subscriptions or make the repositories public.

## Further reading

- [Required App Builder backend](https://github.com/hardmanad/ab_expressuraproxy)
- [Adobe Express development tools and sideloading](https://developer.adobe.com/express/add-ons/docs/guides/getting-started/local-development/dev-tooling)
- [Express OAuth SDK](https://developer.adobe.com/express/add-ons/docs/references/addonsdk/app-oauth)
- [Adobe user-authentication implementation guide](https://developer.adobe.com/developer-console/docs/guides/authentication/UserAuthentication/implementation)
- [Express document/export API](https://developer.adobe.com/express/add-ons/docs/references/addonsdk/app-document)
- [Unified Approvals API](https://developer.adobe.com/workfront-apis/api/approvals/unified-approvals)
