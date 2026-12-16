# Workfront Approvals - Release notes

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
