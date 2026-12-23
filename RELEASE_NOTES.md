# Workfront Approvals - Release notes

## 1.1.0 - Unified single-tenant and multi-tenant service modes

- Consolidate single-tenant and multi-tenant service modes into one code base.
  Select the frontend mode with `EXPRESS_ADDON_SERVICE_MODE` and match the
  backend's `SERVICE_MODE`; separate mode-specific source branches are no longer
  required.

- Remove legacy Files-backed tenant tracking and migration support from the
  matching backend. Both profiles require Database authority; existing migrated
  identities and immutable routing markers are preserved.

- Maintain one frontend source tree for self-hosted and publisher-hosted deployments.
- Fresh self-hosted installations use a fixed host/organization, administrator-only
  Database and deletion-subscription setup, and individual OAuth with remembered
  or panel-only sign-in. Normal access remains blocked before setup.
- Use the same capability-driven concurrent upload/approval pipeline in both profiles.
- Add administrator uninstall preparation for owned subscriptions, without deleting
  Workfront content or local tracking.
- Require explicit build settings; remove maintainer-specific fallback credentials
  and manual-token connection screens.
- Different profiles require separate App Builder workspaces. Existing legacy
  single-tenant JSON installations are not migrated by this release.

Requires the matching unified backend. No live deployment or public publication
is performed by building this frontend.

Packaged on December 22, 2026, as
[workfront-approvals-1.1.0-multi-tenant-20261222T234630Z.zip](builds/workfront-approvals-1.1.0-multi-tenant-20261222T234630Z.zip).
This multi-tenant build uses the current Production backend configuration with
developer tools and source maps disabled. The shared source also supports
single-tenant builds with matching frontend and backend configuration; this ZIP
contains only the configured multi-tenant add-on, not the backend.

## 1.0.2 - Private link version

- Repackage the 1.0.1 release with manifest version 1.0.2 for a new Private link version in Adobe Express Add-on Manager.
- No application code or deployment configuration changes; all other bundled files are byte-for-byte identical to 1.0.1.

Packaged on December 21, 2026, as
[workfront-approvals-1.0.2-multi-tenant-20261221T233427Z.zip](builds/workfront-approvals-1.0.2-multi-tenant-20261221T233427Z.zip).

## 1.0.1 - Upload checklist display

- Keep post-export preparation within the active **Upload to Workfront** checklist step instead of showing a separate "Preparing submission..." indicator.
- Keep that upload step active for both single-file and multi-file submissions while preparation is in progress.
- Preserve separate feedback while saving completed submission details.

Packaged on December 21, 2026, as
[workfront-approvals-1.0.1-multi-tenant-20261221T191701Z.zip](builds/workfront-approvals-1.0.1-multi-tenant-20261221T191701Z.zip).
This multi-tenant build targets the Production backend with developer tools and
source maps disabled. The ZIP contains only the Express add-on; backend fixes
must be deployed separately.

## 1.0.0 - Production release

- Build against the Production App Builder backend and its OAuth credentials.
- Retain organization setup, background account cleanup, and document reconnection from 0.3.2.

## 0.3.2 - Organization lifecycle and document reconnection

- Simplify organization setup to one administrator connection action, with clear guidance for non-admins.
- Delete add-on accounts through durable background cleanup, then return to a fresh-customer setup experience.
- Reconnect complete previous submission bundles after organization recreation without re-uploading files or recreating approvals.
- Add **Forget previous document link** with confirmation; preserve Workfront content and current-connection links.

Requires the compatible App Builder backend. The ZIP contains only the Express
add-on; it does not deploy the backend.

## 0.3.1 - Upload performance and status improvements

- Reduce upload and attachment overhead, with concurrent file uploads and approvals.
- Show version-update progress during Express export, including video rendering.
- Display ESM version numbers from the system-managed ESM version index.
- Clarify that unavailable documents may have been deleted or had their access changed.

## 0.3.0 - Multi-tenant private pilot

- Connect to an administrator-registered Workfront instance using your Adobe account.
- Set up managed deletion subscriptions through the administrator onboarding flow.
- Submit designs, upload new versions and recall approvals when authorized.
- Restore remembered tenant connections and review confirmed deletion evidence before removing saved metadata.

This private pilot targets the publisher's MultitenantStage backend. External-
organization OAuth access still requires Adobe authorization; installing the
private Express listing does not grant that access. Use test content only.
The distribution build disables developer tools and source maps.

## 0.2.0 - Updated build

- Submit new versions to existing Workfront documents with an Adobe OAuth connection.
- View multi-file exports as one submission, with grouped progress and a separate approval status for each file.
- Recall pending approvals with one group action. Checks run before recall; failures stop processing and keep new versions blocked until the group is ready.
- Upload all files before requesting approvals. Recover unfinished updates without re-uploading confirmed attachments.
- Search only projects with ESM storage for the Workfront and Frame.io integration.
- See clearer Workfront version and approval-status labels, improved spacing, and loading indicators during network requests.
- Return to the home/status view after submitting. Create an entirely new submission from a collapsed section.
- Hide manual connection settings and saved-link cleanup tools unless developer mode is enabled.
- Clear saved links when Workfront deletion is confirmed, while preserving links when access or network errors prevent confirmation.
- Show Frame.io readiness only when required, rather than as an unconditional upload step.

### Deployment requirement

Rebuild and redeploy the Workfront proxy before using this package. The project
picker now calls `searchEsmProjects`, which uses API v22.0 with
`esmID_Mod=notnull`. Other Workfront operations retain their configured API
version (v21.0). The add-on ZIP does not deploy or include the App Builder backend.

The package and manifest version remain 0.2.0. This is an updated build, not a
version-number change.
