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
Approval requests, guarded version updates, and confirmed deletion-metadata review.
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

### Workspace-specific deployment configuration

Proxy URLs and public OAuth settings are now build-time configuration, not
customer-editable connection overrides. The ignored frontend `.env` accepts:

Select the frontend experience independently of the five workspace variables:

```dotenv
EXPRESS_ADDON_SERVICE_MODE=multiTenant
```

Allowed values are exactly `singleTenant` and `multiTenant`; unset defaults to
`singleTenant` for compatibility. Match the backend's `SERVICE_MODE`. Invalid
values fail the build; the browser does not guess the backend mode or fall back
to another authentication flow.

In `multiTenant`, registered-instance sign-in is the main connection screen,
not an experimental disclosure. Single-tenant sign-in, its diagnostic/manual-token
forms and the legacy developer-mode trigger are absent. Old single-tenant saved
sessions are neither read, resumed nor erased. A valid remembered tenant account
reconnects automatically on opening the add-on. Fresh sign-in/restore opens the normal
submission panel directly; the previous read-only project/template test UI and
experimental submission launcher are removed.

New-instance registration and deletion-subscription setup remain under
**Set up a new Workfront instance (administrator only)** below the primary sign-in.
This only collapses first-time administrator setup, not the normal tenant workflow.
System-administrator authorization remains enforced by the backend.

| Variable | Purpose |
| --- | --- |
| `EXPRESS_ADDON_PROXY_BASE_URL` | Runtime package URL, ending in `/api/v1/web/expressuraproxy` |
| `EXPRESS_ADDON_OAUTH_SPA_CLIENT_ID` | Public panel-only OAuth client ID |
| `EXPRESS_ADDON_OAUTH_WEB_CLIENT_ID` | Public remembered-session OAuth client ID |
| `EXPRESS_ADDON_IMS_ORG_ID` | Publisher's configured IMS organization |
| `EXPRESS_ADDON_WORKFRONT_HOST` | Legacy single-tenant Workfront hostname |

Set all five workspace values together. The service-mode setting above can be
changed independently. Explicit shell environment variables take precedence
over `.env` as a complete group; partial/invalid overrides fail instead of mixing workspace URLs
and client IDs. With none set, the original private Stage defaults remain.
All four action URLs (approvals, Workfront, code exchange and remembered sessions)
derive from the one base URL. OAuth scopes and developer-tools behavior are unchanged.

The backend's `npm run workspace:use` helper can populate these public values
directly from a downloaded workspace export. See the required
[App Builder backend](https://github.com/hardmanad/ab_expressuraproxy) for the
import command. **Never copy the workspace export or backend `.env` into the
frontend**, and never put Runtime keys, OAuth secrets, tokens or encryption keys
in frontend configuration. Only the whitelisted public values are injected.

To move to Production, import that workspace using the same helper (or change
all five public variables together); no source URL edits are needed. Remembered
sessions are isolated by proxy base URL and Web App client ID, so another
workspace's saved capability is not sent to the new endpoint or erased.
The original Stage storage key is retained for compatibility.

These are build-time settings: **restart an already-running development server
and reload the add-on in Express** after changing them. For distribution,
rebuild/package with the selected configuration. An existing ZIP or running
server is not automatically switched by an `.env` change. Deploy the matching
backend actions before testing the new endpoints. Publishing still requires the
remaining multi-tenant readiness work and production CORS/OAuth configuration.

### Private cross-organization pilot

The pilot listing is hosted at `https://wnlmil8l9.wxp.adobe-addons.com`.
Keep its build pointed at MultitenantStage using the ignored frontend `.env`
workspace values above, with `EXPRESS_ADDON_SERVICE_MODE=multiTenant`. Package
with developer tools and source maps disabled:

```sh
EXPRESS_ADDON_SERVICE_MODE=multiTenant EXPRESS_ADDON_DEVTOOLS=false npm run package
```

Before sharing, add the exact hosted origin (without a trailing slash) to the
backend's `ALLOWED_ORIGINS`, `WORKFRONT_PROXY_ALLOWED_ORIGINS` and
`OAUTH_ALLOWED_ORIGINS`, preserving existing local/test origins. Deploy the
compatible backend configuration to MultitenantStage; local `.env` changes do
not update deployed actions. Verify upload-storage CORS accepts the hosted
origin too. The listing origin does not replace the Express SDK OAuth redirect
URIs documented below.

In Express **Manage add-ons**, open this listing's **Private link** tab, upload
`dist.zip`, add release notes and the 144 x 144 icon, then create/copy the private
link. Share it narrowly with the pilot administrator first. Use fresh Express
test documents and the customer's own Workfront administrator setup; the link
does not grant OAuth/API entitlements or restrict installation to that customer.
This pilot is not public Marketplace release approval.

### Hidden developer tools

In `singleTenant` mode, click **Workfront approvals** at the top of the panel five times within two seconds
to toggle developer mode. Keyboard users can focus that heading button and press
Enter five times. Developer mode reveals **Developer connection** (manual tokens
and proxy URLs) on the connection screen. A visible **Hide developer tools**
button also turns it off.

Developer mode is off by default and resets when the panel reloads; no browser URL
parameter is required. Normal version status, recall, new-version controls, receipt
recording, and actionable errors remain available without developer mode. This is
a UI visibility setting, not an authorization or security boundary.

### Marketplace preparation (in progress)

Multi-tenant implementation is being prepared separately from the current
single-tenant integration. The backend's `multi-tenant` branch now includes an
initial fail-closed tenant request boundary and a provisional persistent
connection registry, verified Workfront administrator preflight, explicit binding
registration, experimental ordinary-user read-only access, and explicit
administrator-controlled automatic deletion subscription provisioning.
Experimental registered-instance accounts can also opt into tenant-bound
remembered sign-in, with automatic restore during the original 30-day window.
Experimental first submissions now connect the existing export/upload/attachment/
approval workflow through tenant-scoped storage and the current user's grant.
External-customer certification, tenant version updates and production
subscription lifecycle/health management remain unfinished; this is not a
production-ready multi-tenant service.

The frontend supports a build-time hardening switch:

```sh
EXPRESS_ADDON_DEVTOOLS=false npm run build
```

This removes the developer-mode trigger, manual token/custom-proxy form, and
developer saved-link tools from the compiled UI. It also disables source maps.
The same variable can be used with `npm run package`. The default remains `true`
to preserve the current private/development workflow. Invalid values fail the build.

This switch is not tenant authorization, subscription-health enforcement, or
Marketplace readiness. The current deployment configuration still targets the
single-tenant backend. Do not publish this build as a working multi-tenant product.
Supported external-organization authorization, automatic subscription management,
and tenant-isolated backend services remain required before public release.
The approved onboarding policy requires a Workfront administrator and allows
submission after both deletion subscriptions are authoritatively registered and
other tenant services are ready. Delivery is reported separately as unverified
until observed; no test documents are created or deleted for verification.

### Read-only sign-in check (single-tenant frontend)

The connection screen includes **Check panel-only sign-in**, separate from
**Connect to Workfront**. It uses a fresh SPA OAuth/PKCE exchange and keeps the
short-lived token only in memory. It does not call the connection callback,
save or revoke a remembered session, query approval templates, upload files,
or change documents. The remember-browser checkbox does not affect this check.
It does **not** test the separate remembered Web App credential or refresh flow.

The results distinguish:

- **Adobe individual identity:** whether the fixed Adobe UserInfo endpoint
  accepts the token and verifies an individual. OAuth/token-exchange completion
  is reported separately from this backend check.
- **Organization authorization:** in single-tenant mode this checks the
  configured backend's authorization, not discovery of an external user's
  organizations. In multi-tenant mode it requires the server-owned membership
  verifier; missing configuration or an unavailable contract remains **Unverified**.
  A browser organization header is never membership evidence.
- **Workfront project access:** one bounded, read-only project query, using the
  same individual token and only a server-trusted destination. It is skipped
  when organization authorization or an active tenant connection is missing.
  A passing read does not establish administrator, URA or subscription rights.

To try it:

1. Deploy the updated `workfront-proxy` action from the required
   [App Builder backend](https://github.com/hardmanad/ab_expressuraproxy).
   No deployment is performed by these source changes; an older action will
   report an unsupported diagnostic operation.
2. Reload the add-on in Express using the current development build, or rebuild
   and load a new package. The existing 0.2.0 ZIP does not contain this change.
3. On the disconnected connection screen, click **Check panel-only sign-in**
   and complete Adobe sign-in in its popup.
4. Read each result independently. The panel should stay disconnected and show
   a diagnostic request ID. A successful Adobe check with failed/unverified
   organization authorization is not a failed Adobe login.
5. With an external account, do not expect the existing fixed-organization
   deployment to certify that account's organization or query its Workfront
   instance. Multi-tenant verification/onboarding remain separate unfinished work.

Neither **Connect to Workfront** nor the default remembered-session flow changes.
The diagnostic remains available in builds with developer tools disabled.

### Multi-tenant administrator preflight

With `EXPRESS_ADDON_SERVICE_MODE=multiTenant`, the disconnected screen starts with
registered-instance sign-in. First-time setup is available under
**Set up a new Workfront instance (administrator only)**:

1. In the new App Builder workspace, set `SERVICE_MODE=multiTenant` in the
   backend's local environment, then build/deploy the actions. Naming the workspace
   MultitenantStage does not enable this setting. The unchanged `singleTenant`
   profile explicitly rejects these setup operations.
2. Set `EXPRESS_ADDON_SERVICE_MODE=multiTenant` in the frontend, restart the
   development server/rebuild and reload the add-on. Expand only the first-time
   administrator setup section if this instance is not registered yet.
3. You must be a **Workfront System Administrator**; setup fails for other users.
   Enter only your customer subdomain, such as `company`. The fixed
   `.my.workfront.adobe.com` suffix appears beside the input, with
   `company.my.workfront.adobe.com` as an example. This production-only field
   rejects complete hostnames, URLs, paths and multi-label inputs. Click
   **Sign in and check administrator setup**. Fresh SPA PKCE is used;
   remembered sessions are not read, saved or revoked.
4. After validating your individual Adobe identity, the backend calls the fixed
   `/attask/api/unsupported/cust/currentCustomer?fields=imsOrgID` endpoint using
   that same grant. Workfront supplies the customer and Adobe organization IDs;
   no organization picker, publisher default or organization header is used.
5. The backend reads `/attask/api/v21.0/session` with the same individual grant
   and requires canonical `userID`/`customerID`, a customer matching
   `currentCustomer`, and boolean `isAdmin=true`. Inactive users are rejected
   by Workfront with HTTP 401; this response has no `isActive` field. Session
   credentials are never returned or logged. The authenticated
   `currentCustomer` response supplies the canonical `imsOrgID` binding; no
   standard `CUST/<id>` GET is used (CUST metadata exposes no standard operations).
   No fallback token, identity or hostname is used.

Successful checks **do not activate a connection or enable submission**. They
do not register subscriptions, verify event delivery or certify commercial URA.
The access token is held only for the current check; every attempt signs in afresh.
Normal Connect and the remembered-session workflow remain unchanged.

This setup flow does not call the IMS organizations endpoint and does not need
`read_organizations` or `read_pc.workfront`. It verifies Workfront customer access,
not general Adobe organization membership. The user-approved `unsupported`
customer endpoint is confined to this fixed read-only request; other Workfront
reads retain API v21. Its authenticated response and the user/admin checks still
need live verification after deployment. Existing tenant connection/data-plane
approval membership gates, subscription provisioning and commercial certification
remain unfinished. Registered Workfront reads use same-grant customer/session
verification instead of IMS organization discovery. No backend deployment or local service-profile change is performed
by these source changes.

The OAuth popup's **Successful** message confirms only OAuth completion.
The resolved organization and customer appear only after all backend checks
succeed. Failures show a safe error code and UUID request reference.
Do not send tokens, OAuth responses or unsanitized HAR captures when reporting
these errors. A separate remembered-session warning after switching profiles
does not explain a Workfront setup failure.

### Registering a tenant and testing ordinary-user access

After the administrator preflight succeeds:

1. Click **Register this Workfront connection**. This explicitly saves the shared
   customer/Adobe-organization/hostname binding on the publisher backend.
   Complete a fresh system-administrator sign-in; the backend repeats all checks
   rather than trusting the earlier report. No administrator token is stored.
2. The panel reports **Workfront connection registered**. This is binding
   registration only: submissions stay disabled and this step does not provision
   deletion subscriptions.
3. Use **Sign in to registered instance** with an ordinary Workfront account.
   The same customer subdomain is required. The frontend constructs the full
   production hostname; backend request contracts remain unchanged.
   The backend verifies that user's own session
   and customer access against the registered binding; admin rights are not
   required.
4. Sign-in opens the normal submission panel automatically. Search for a project,
   select an approval template and review export options there. No file is sent
   until **Submit for approval** is selected.
5. **Disconnect** returns to the tenant sign-in screen and revokes the connected
   saved account where applicable. Closing the panel clears memory-only access;
   remembered tenant accounts reconnect automatically until their absolute expiry. These
   controls do not touch the separate single-tenant remembered-session storage.

An absent registration, denied/revoked access, suspended connection or mismatched
customer/organization/host fails explicitly. There is no publisher/admin-grant
fallback. Registration has no automatic retries; after an uncertain result,
repeat explicitly using the same hostname to reconcile the same immutable
binding. Existing connections cannot be repointed to another customer/host.

Deploy the updated Workfront action and rebuild/reload the frontend before live
testing this phase. Confirm registration survives a reload, ordinary-user search
works, an unauthorized user is denied, and sign-in does not start submissions.
Ordinary-user project search against another administrator's registered binding
has passed the user's live test. Cross-customer OAuth approval, production
registry guarantees/lifecycle, production session key rotation, external-customer
subscription certification and commercial URA remain separate gates.

### Testing registered-instance approval templates

After the publisher deploys the updated **approval-proxy** and **workfront-proxy**,
reload the add-on in `multiTenant` frontend mode:

1. Sign in to the registered customer instance, or automatically restore its saved
   ordinary-user account.
2. The normal submission form opens automatically. Choose a project and use its
   **Approval template** field; the separate read-only test controls are retired.
3. An empty authorized list is shown explicitly; denied or failed requests are
   errors, never empty-list fallbacks.

This reuses the working single-tenant connector and `ApprovalProxyClient` with
the current individual's token and the verified customer's hostname. It does
not require another sign-in, administrator privileges, new credentials or
customer environment configuration. A remembered account may refresh its
access token through the existing session mechanism.

Selecting a template does not export, upload, create documents or apply approvals;
the explicit submission button performs those writes. The publisher confirmed live template listing and
detail loading on the current registered instance. Commercial support remains a
release gate, not a reason to replace the experimental authentication model.

### Testing experimental tenant submissions

The publisher approved experimental admission using both saved, confirmed
managed deletion registrations. This is not continuous subscription-health
verification; production health and external-customer certification remain open.

1. Rebuild and deploy the backend to MultitenantStage, including **workfront-proxy**,
   **workfront-upload-worker** and **approval-proxy**, using the existing workspace
   configuration. Rebuild/reload the add-on. No new customer credentials or
   customer-owned deployment are required.
2. Ensure the registered instance has completed fresh-admin deletion subscription
   setup. Sign in as an ordinary registered-instance user, or automatically restore
   that user's saved account.
3. Successful sign-in or automatic remembered-account restore opens the main
   panel automatically. A quiet role/configuration check selects normal
   submissions, a simple ask-administrator message, or the administrator recovery
   screen. Upload readiness is not a prerequisite for reaching that recovery
   screen. Opening the panel performs no export or document write.
4. In the existing form, select an accessible ESM project and approval template.
   Export formats are intersected with the upload service's supported MIME types.
   Readiness is checked again before export; exported files must be nonempty and
   within the returned per-file type/size limits before any upload begins.
5. Click **Submit for approval** on a document you intend to upload. Verify the
   resulting Workfront document attachment, applied template and integrated
   Frame.io review. Receipts/progress retain confirmed document/version references.
   This live mutation test is publisher-run; offline tests do not certify it.
6. Only a definite Frame.io-not-ready rejection permits safe approval continuation.
   After an unknown attachment/approval outcome, keep all displayed references and
   reconcile the existing submission; do not upload again or blindly retry.

Tenant version groups and requester-only recall are now connected as described
below. Authenticated deletion-subscription health and repair are described below;
automatic deletion-proof cleanup and unattended monitoring remain unavailable.
The existing single-tenant workflow is preserved. The
publisher-admin customer page remains the final feature after functional
multi-tenancy.

### Testing tenant version updates and recall

Rebuild/deploy the backend actions together, including **workfront-proxy**,
**workfront-upload-worker** and **approval-proxy**. Rebuild/reload both the panel
and Document Sandbox using the same add-on identity. No new credentials,
subscriptions or environment settings are required. This is still the approved
experimental user-token connector, not production health certification.
Deploy while no submissions/uploads are active; rollback requires code that can
read the new shared-ledger fields and group-reference envelope.

1. As the same registered-instance user, submit an intended test file after this
   update. The first submission now records a customer-bound version-group link
   before uploading. Confirm its Workfront attachment/approval, then return home.
2. Verify **Version updates** shows the file and its current version/approval.
   Close/reopen the same Express file and confirm the group remains visible.
3. While approval is pending, verify another version is blocked. Use **Recall
   Approval** (or **Recall all approvals**) and explicitly confirm. Only the exact
   current requester with edit access can recall; no file is uploaded by recall.
   Partial or uncertain results remain blocked until status is confirmed.
4. Edit the Express content, choose **Submit new version**, review the fixed
   project/format/scope and template choices, then **Submit updated files for
   approval**. Verify the same Workfront DOCU has a new version, the previous
   version remains available, and approval/Frame.io review applies to the new
   version rather than another copy of the document.
5. For an entire-document PNG/JPG submission, an added page creates a new DOCU;
   an existing page gets a DOCV; a removed page is excluded without deleting its
   Workfront document or approval. Pending approvals across the selected group
   must be cleared before updating. Aggregate exports update their single DOCU.
6. If a normal test produces a partial result, use **Resume unfinished update**.
   It reconciles saved operations and never repeats uncertain attachments or
   approval requests. Do not manufacture network failures or re-upload to
   resolve an unknown outcome.

Previous customer-bound v2 receipts without group links can use **Set up version
updates for existing submissions** with explicit page mapping. The server
accepts only the same user's exact retained attachment IDs in that connection;
unbound v1 links and another user's/customer's attachments are not enrolled.
Account, connection and source-document checks preserve unrelated metadata.

Document cards combine each Workfront document's versions into one visible entry.
Per-upload receipts remain internal history, not separate submissions. Missing
or inaccessible targets keep their metadata. Only an authenticated document
deletion notification enables explicit metadata-deletion review in that same
card. There are no general manual unlink controls. Confirmed cleanup preserves
other files and cannot resolve uncertain-write locks or erase backend journals.

Group references now use a v2 envelope under the existing group metadata key
when customer associations are present. New readers preserve mixed legacy
references, exact connection identity and quota limits; old readers fail closed.
Deploy compatible backend consumers together: the shared ledger now also retains
bounded groups/operations/target locks. Publisher live certification is still
required; the assistant performed no deployment, upload or recall.

### Deletion-subscription health and repair

Configuration checks are quiet and exception-only. The backend verifies the
current Workfront user's system-administrator status from that user's
authenticated Workfront session, not a browser setting.

| User and configuration | Panel behavior |
| --- | --- |
| Ordinary user, no confirmed problem | Normal submission UI; no health area, status, timestamps or maintenance controls. |
| Ordinary user, configuration problem | A short message asks their Workfront administrator to sign in and fix the add-on. New file/version uploads are blocked; no diagnostics or repair controls are returned to that user. Existing history/recall remain independently available. |
| Administrator, successful verification or age alone | Normal submission UI; no health area or maintenance controls. |
| Administrator, verification failed/inconclusive | Only the verification problem and recovery controls, including safe failed-step/HTTP-status/error-category details. Ordinary users retain upload access based on the last verified configuration. |
| Administrator, configuration problem | All submission forms and saved submission data are replaced by the current problem and recovery controls. |

On connection, the panel quietly requests role-aware status. While it is visible
and no submission/version operation is active, it refreshes that status at
one-minute intervals. Ordinary users read the shared saved configuration state;
they do not call the privileged subscription-management API. Administrator
requests also check Workfront's actual subscription configuration using the
same signed-in account's ephemeral session. Backend checks are rate-bounded
across callers. These read-only checks do not open a new sign-in popup or change
Workfront subscriptions.

On the administrator problem screen, **Check again** performs a fresh read-only
check with the current administrator grant, bypassing the automatic check's
one-minute rate window without opening another sign-in popup. It then rereads
role-aware status and never blindly repeats writes.
**Repair subscriptions** requires explicit confirmation and a fresh
administrator sign-in using **Sign in and repair**. Repair is limited to this
connection's managed subscriptions. Customer documents and saved links are not
changed. Disabled/frozen/configuration conflicts may require the indicated
manual administrator/publisher recovery; no unsupported enable endpoint is
invented. Once the problem is resolved, the recovery screen disappears and
normal submissions return.

The 24-hour check-age threshold does **not** expire upload access or create a
visible maintenance warning by itself. A transient provider read failure is not
proof that a previously verified subscription broke. Incomplete setup,
confirmed subscription problems and unresolved repair writes block new uploads
server-side; a failed check cannot erase a known problem.
An inconclusive check is nevertheless a visible administrator problem, not a
healthy result. Administrator submission data stays hidden until verification
succeeds, without turning a transient failure into a connection-wide upload ban.
The failed check identifies the saved-subscription lookup versus the follow-up
list search, with a safe HTTP status/error category. Provider bodies, messages,
headers and credentials are not exposed. A malformed or incomplete list does
not prove deletion and cannot authorize a replacement.

Historical delivery and coverage evidence remains on the backend, not in the
normal panel. Notification silence does not indicate failure. Repair does not
prove that missed notifications were recovered, and removing a document
relationship still requires explicit confirmation.

This is not unattended monitoring: when only ordinary users are connected,
status reflects saved connection-wide evidence. Live provider verification needs
an authorized administrator session. Scheduled checks without an administrator
present still require a supported, explicitly authorized renewable grant; no
administrator token is silently retained.

#### Testing the health area

Deploy compatible backend consumers together while uploads/submissions are idle,
including the Workfront proxy, private upload worker, approval proxy and deletion
receiver. Then rebuild/reload the panel and Document Sandbox. Existing settings
and webhook secrets are reused; no new credential or environment setting is
required. Older backend readers may not understand the added health/delivery
fields, so do not roll back only one consumer.
The readiness revision no longer includes verification timestamps, so an
unchanged successful check does not invalidate an upload. Previously staged
uploads can have the older revision and receive `TENANT_READINESS_CHANGED`;
deploying while idle avoids that transition. Retained submission tracking stays
readable. Do not blindly replay a provider write to resolve a revision error.

1. Connect as an ordinary registered-instance user. Verify the normal submission
   screen has no subscription-health area, timestamps, check or repair buttons.
   Repeat with a system administrator on a working connection: the result should
   look the same and checking should not open another sign-in popup.
2. On an intended development connection with an independently confirmed
   subscription problem, connect as an administrator. Verify only the problem
   screen appears: no submission form, version history or saved-link data.
   Do not disrupt a working customer connection merely to test recovery.
3. Connect to that affected instance as an ordinary user. Verify only a generic
   administrator-configuration message appears, without DOCU/DOCV diagnostics
   or repair controls, and new uploads cannot proceed.
4. As the administrator, use **Check again** or explicitly authorize repair
   where supported. A different customer's administrator must not be able to
   repair this connection. After resolution, verify normal submission UI
   returns automatically and the maintenance information disappears.
5. If a repair outcome is uncertain, check/reconcile before attempting another
   repair. Do not create duplicate subscriptions or repeat a document upload.
   Old verification times alone must not block ordinary-user submissions.

### Tenant deletion notifications and document cards

The publisher confirmed the first live experimental submission succeeded,
including the Workfront attachment, approval and integrated Frame.io review.
Document cards use historical deletion evidence and explicit metadata-deletion
consent, not automatic cleanup or unrestricted manual unlinking.

After rebuilding/deploying the updated backend and rebuilding/reloading the
add-on:

- New tenant receipts store a compact v2 customer/connection association in the
  existing metadata key. Legacy v1 links remain readable but unverified; they
  are not silently associated with the current customer or enrolled by the browser.
- The main **Documents** cards contain status, version actions and deletion
  review. There is no separate saved-links/cleanup section. Multiple uploaded
  versions of one scoped Workfront DOCU appear once, including receipts without
  a loaded version group. **Refresh status** uses the current user's grant.
  Another customer, connection or user's unowned submission cannot supply evidence.
- An unavailable document without a confirmed document-deletion notification
  shows a friendly Workfront permission message directing the user to a system
  administrator. Internal group/ownership errors are not displayed. Existing-file
  version actions and version-update setup are not offered for inaccessible
  documents; **Create a new submission** remains available. Network/service
  failures remain explicit rather than being presented as permission denials.
- The backend matches the authenticated, bounded inbox against retained
  server-created attachment records. DOCU applies to tracked versions of that
  document; DOCV applies only to its exact version. It processes on demand when
  evidence is requested, outside webhook ingestion. Unmatched events expire
  logically after 24 hours; this is not an unattended processing/coverage guarantee.
- **No metadata is removed automatically**, including after a permission denial,
  404, missing event, expired buffer or failed check.
- When a document cannot be read and authenticated DOCU deletion evidence covers
  its saved versions, its main card shows **Review deleted document**. Choose
  **Agree and delete metadata** only if it has not been restored; **Keep metadata**
  cancels. Confirmation rechecks evidence, source identity, current document
  availability and affected group revisions before editing shared metadata.
  An available/restored document, failed availability check or unfinished update
  prevents cleanup. Workfront documents, approvals and backend journals are not deleted.
- A DOCV-only notification never authorizes clearing the whole document's metadata.
  Older version receipts do not appear as duplicate cards or separate warnings.

Older builds reject v2 metadata rather than overwrite it. New builds read both
versions, preserve mixed legacy/customer-bound links, measure compact UTF-8 bytes
against the real Express quota and guard against copied files, navigation,
concurrent receipt replacement and read-only documents. Metadata publication
identity/rollback certification remains release work.

For publisher testing, use a newly recorded v2 receipt for an intended submission
and only a Workfront deletion you independently intend to perform. After its real
notification arrives, refresh saved links and verify the notice appears while
the link remains. Explicitly remove it only if desired. Old v1 receipts from the
earlier successful build remain unverified/manual-only. No synthetic document,
deletion probe, live deletion or deployment was performed by the assistant.

### Remembering an ordinary user's registered-instance account

Deploy the updated **oauth-session** and **oauth-session-cleanup** actions to the
multiTenant workspace, then rebuild/reload the frontend. The existing Web App
credential, secret, encryption key and exact-origin configuration are reused;
customers do not supply developer credentials or change environment files.

1. Enter the registered customer subdomain and select **Remember this
   registered-instance account for up to 30 days**. This defaults on; clear it
   for panel-only access on a shared browser. It is independent of the legacy
   Connect remember checkbox.
2. Click **Sign in to registered instance**, using an ordinary user's account.
   The confidential Web App PKCE flow requests `offline_access`. The backend
   verifies that grant's individual, customer and active registered connection;
   it never substitutes an administrator's grant. Test read-only project search.
3. Close and reopen the panel. The last remembered instance is restored
   automatically, without entering its subdomain, opening OAuth or confirming
   the account again. The backend still revalidates the original user's access
   and immutable tenant binding. That account may differ from the currently
   signed-in Express account; disconnect and sign in afresh to switch users.
   Reopening does not extend the original 30-day expiry. At expiry, the panel
   prefills the instance and shows **It's time to sign in again** with a
   **Sign in again** button for fresh OAuth. Revoked or unavailable sessions
   report an error rather than silently reconnecting or retrying a grant.
4. Search again. Near-expiry access is refreshed using a conditional single-use
   rotating grant; unknown grant outcomes require a new sign-in, never replay.
5. Click the **Connected to Workfront** bar, fixed to the bottom of the add-on
   below the scrollable content, to slide up **Disconnect**. This stays available
   during version review, submission results and administrator recovery, and is
   disabled while operations are in progress. Reduced-motion preferences disable
   the slide animation. Successful disconnect revokes the integration session and
   removes its browser credential, not the organization's shared registration or content.
   A failed revocation retains the reference so it can be explicitly retried.
   The nonsecret last-instance address is retained for sign-in and to avoid
   automatically selecting a different saved account after disconnect.

Browser storage contains only a sensitive opaque session credential and bounded
expiry/client/tenant/connection/org/host metadata, not access or refresh tokens.
Access tokens remain in panel memory; refresh grants remain encrypted on the
backend. Saved capabilities are isolated by workspace, Web App client and host;
legacy session records are never migrated or auto-resumed by this flow.
Older per-instance tenant sessions without a last-instance address can be
discovered automatically when exactly one exists in the current workspace.
If several exist, sign in to choose the desired instance; the add-on does not
arbitrarily select an account.
Both cached-token resume and rotation revalidate same-grant Workfront access and
the immutable active registry binding. Absolute expiry remains 30 days.
Production retention/capacity approval, managed key rotation and external-customer
Web App OAuth certification remain open. Remembering/resuming an account alone
does not start a submission.

### Disabled organizations and customer-requested removal

In multi-tenant mode, `TENANT_CONNECTION_SUSPENDED` replaces the normal submission,
version, health and connection controls with an organization-disabled screen.
Other authorization failures do not imply that the organization is disabled.
Ordinary users are directed to their Workfront system administrator.

A system administrator can leave the organization disabled, retaining its data,
or explicitly remove the organization's publisher-held add-on metadata for all
users. A separate fresh Adobe sign-in verifies Workfront administrator authority;
normal connection/session admission remains blocked. Removal requires the exact
Workfront hostname and an all-users, irreversible-removal acknowledgement.
Existing Express, Workfront and Frame.io documents, versions, approvals and assets
are preserved, as are references already saved in Express documents.

The backend owns the removal lifecycle. The panel displays its authoritative
status and requires explicit continuation when work is blocked or incomplete.
A pre-existing unclaimed offboarding job requires the same explicit deletion
consent before adoption; the panel does not bypass consent with Continue or
replace its job ID. Backend continuation locks are respected.
A lost acknowledgement requires a status refresh, not an automatic new removal.
No completion message is shown until the backend reports completion. Leaving the
screen only forgets that host's browser reference; it does not attempt to revoke
an already-disabled normal session or clear another organization's reference.
The confirmation describes the minimal token-free completion receipt and backup
retention separately from live add-on metadata.

Deploy the matching customer-deletion Workfront backend operations before using
this UI. Building these sources does not deploy them or erase a live organization.

### Automatically setting up deletion subscriptions

After registering the connection and deploying the updated **Workfront action and
webhook receiver** to MultitenantStage:

1. Reload the add-on in `multiTenant` frontend mode, enter the customer subdomain
   and expand **Set up a new Workfront instance (administrator only)**.
2. Click **Sign in and set up deletion subscriptions** and complete a fresh
   Workfront system-administrator sign-in. This is explicit consent to create or
   reconcile the publisher-managed DOCU/DELETE and DOCV/DELETE subscriptions.
   It does not create, delete or upload any document.
3. Check **Deletion subscriptions registered**. Both registrations must be
   authoritatively confirmed by Workfront. Delivery is initially **unverified**;
   each type changes to observed only when a real authenticated Workfront
   notification reaches the durable receiver. No test deletion or self-ping is
   required or performed.
4. To recheck current registration and any actual delivery observation, use the
   same button with a fresh administrator sign-in. Do not manually recreate
   subscriptions after an uncertain result: the backend reconciles its existing
   intents and identifiers without blind POST retries.

No administrator session credential is saved or returned to the panel, and no
webhook token, environment editing, API key or customer App Builder project is
requested. The backend obtains the Event Subscription API's `sessionID` from
Workfront's same-grant `/session` response during that invocation only.

Registration is a point-in-time check, not an ongoing health guarantee. The
authenticated health/repair controls above supplement saved registration checks;
overdue verification alone does not expire ordinary-user upload access.
Unattended processing, coordinated retention, unattended health/repair,
commercial certification and secret rotation still require implementation and
production validation.
The experimental receiver uses a bounded 256-digest, 24-hour logical-expiry
inbox and keeps delivery observation separate from usable deletion proofs.

The publisher has confirmed both real deletion-notification streams for the
current connection, plus ordinary-user sign-in, project search, explicit remembered
resume after reopening and disconnect. External-customer support, long-lived
refresh and ongoing subscription health are not certified by those checks.
The new upload foundation is locally tested only; the publisher owns deployment.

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

### Deleted Workfront documents and metadata

The add-on does **not** treat a status 404, an empty result, a connector error, or
the original uploader's access as proof of deletion. Another viewer may simply lack
Workfront permissions. Metadata is kept with an unavailable/access message in the
main document card. Other connection/service errors remain explicit.

Deletion-notification review requires the separate App Builder backend's
`workfront-delete-events` receiver and two administrator-managed Workfront event
subscriptions: **Document / DELETE** and **Document Version / DELETE**.
See the backend
[setup instructions](https://github.com/hardmanad/ab_expressuraproxy#deletion-confirmed-shared-link-cleanup-optional).
The legacy receiver is pinned to one Workfront instance and IMS organization;
it does not automatically onboard organizations or register subscriptions at sign-in.
Tenant connections use the separately managed registrations described above.
No new frontend token or secret is needed for document-card consolidation.

Authenticated, customer-matched events create durable deletion proofs. Files storage
retains hashed object IDs and source event timestamps, not document contents or the
full event. A document proof matches all saved versions of that document; a version
proof matches only that saved version. There is no separate enrollment registry:
the receiver can record deletions of other Workfront documents, but the panel only
matches proofs against the current Express file's saved receipts.
It also checks version-group file links, including links whose receipts no longer
fit in Express metadata. Lookups are batched within the API's 20-pair limit.

Opening, reconnecting or **Refresh status** checks notifications without changing
metadata. A closed file is not edited by the webhook. Confirming deletion from the
affected card rechecks the Express source/root and saved versions; a new saved
version requires fresh review. Completed groups use revision-checked writes to
remove only the deleted document and its completed attempt items. Surviving active
and excluded files remain linked. If no files remain, only the Express group
reference is removed. Backend group archives and operation journals are retained.
Unfinished updates and uncertain operations cannot be discarded through cleanup.

Unavailable checks, revision conflicts or read-only Express edits produce explicit
errors. If a later edit fails, completed earlier edits are not silently rolled back:
remaining receipt/group metadata is shown in the same main list for a safe retry.
There is no general metadata-removal button, in developer mode or otherwise.
Previously missed deletions cannot be inferred safely; metadata remains until a
valid notification is available. Refresh/reopen after webhook delivery.
Notifications are historical: a successful current-document read suppresses cleanup,
and Bearer confirmation rechecks availability before any write. Express undo or a
collaborator's changes can restore metadata; cleanup is not a permanent audit trail.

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
