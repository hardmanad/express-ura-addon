import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import type { SubmissionItem } from "../src/workflows/submit";
import { WorkfrontClient } from "../src/services/workfront";
import ProjectSearch from "../src/components/ProjectSearch";
import SubmissionResults from "../src/components/SubmissionResults";
import { submissionLookupError } from "../src/components/DocumentSubmissions";
import { IntegrationError } from "../src/services/http";
import SubmissionVersions, { GroupRecallActions, MultiPageNotice, VersionActions } from "../src/components/SubmissionVersions";
import ConnectionSettings from "../src/components/ConnectionSettings";

vi.mock("https://express.adobe.com/static/add-on-sdk/sdk.js", () => ({
    AppEvent: { documentIdAvailable: "documentIdAvailable" },
    RuntimeType: { documentSandbox: "documentSandbox" }
}));

vi.mock("@swc-react/button", () => ({
    Button: ({ children, onClick, variant, ...props }: React.PropsWithChildren<{
        onClick?: () => void; variant?: string; type?: "button";
    }>) => <button {...props} onClick={onClick}>{children}</button>
}));
vi.mock("@swc-react/progress-circle", () => ({
    ProgressCircle: ({ indeterminate, ...props }: { indeterminate?: boolean; size?: string; label?: string }) =>
        React.createElement("sp-progress-circle", { ...props, indeterminate: indeterminate ? "" : undefined })
}));

const item: SubmissionItem = {
    submissionId: "submission-private-id",
    fileName: "Campaign.mp4",
    phase: "submitted",
    document: { ID: "document-id", currentVersionID: "version-id", name: "Campaign.mp4" },
    upload: {
        submissionId: "submission-private-id", transferId: "transfer-private-id",
        uploadId: "upload-private-id", jobId: "job-private-id"
    },
    requestId: "request-private-id",
    approval: {
        submissionId: "submission-private-id", documentVersionId: "version-id",
        approvalGuid: "approval-private-id", templateId: "template-id", status: "in review",
        isEsmAsset: true, frameSyncStatus: true
    }
};

function render(value: SubmissionItem, busy = false) {
    return renderToStaticMarkup(<SubmissionResults items={[value]} busy={busy}
        projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com" onNewSubmission={() => {}} />);
}

describe("submission results", () => {
    it("keeps approval pending until all uploads are attached, then advances without restarting upload progress", () => {
        const attached: SubmissionItem = { ...item, phase: "attached", approval: undefined };
        const props = { projectName: "Project", workfrontHost: "example.my.workfront.adobe.com", onNewSubmission: () => {} };
        const uploading = renderToStaticMarkup(<SubmissionResults {...props} busy items={[
            attached, { ...attached, submissionId: "second", phase: "uploading", document: undefined }
        ]} />);
        expect(uploading).toContain('data-step="upload" data-state="active"');
        expect(uploading).toContain('data-step="approval" data-state="pending"');
        const approving = renderToStaticMarkup(<SubmissionResults {...props} busy items={[
            { ...attached, phase: "requesting" }, { ...attached, submissionId: "second" }
        ]} />);
        expect(approving).toContain('data-step="upload" data-state="complete"');
        expect(approving).toContain('data-step="approval" data-state="active"');
        expect(approving.match(/class="submission-file-row complete"/g)).toHaveLength(2);
    });

    it("offers one continuation for safe attached files but blocks it if any upload or approval is uncertain", () => {
        const attached: SubmissionItem = { ...item, phase: "attached", approval: undefined };
        const props = { projectName: "Project", workfrontHost: "example.my.workfront.adobe.com",
            onNewSubmission: () => {}, onContinueApproval: () => {}, busy: false };
        const timeout: SubmissionItem = { ...attached, submissionId: "timeout", phase: "failed",
            failedPhase: "waiting", failureCode: "FRAME_SYNC_NOT_READY" };
        expect(renderToStaticMarkup(<SubmissionResults {...props} items={[timeout, attached]} />))
            .toContain(">Continue approval</button>");
        for (const blocker of [
            { ...attached, submissionId: "pending", phase: "pending" as const, document: undefined },
            { ...attached, submissionId: "unknown", phase: "unknown" as const, failedPhase: "requesting" as const }
        ]) {
            expect(renderToStaticMarkup(<SubmissionResults {...props} items={[attached, blocker]} />))
                .not.toContain(">Continue approval</button>");
        }
    });

    it("shows loading feedback while waiting to begin uploads or finish saving submission details", () => {
        const props = { workfrontHost: "example.my.workfront.adobe.com", projectName: "Project", onNewSubmission: () => {} };
        const preparing = renderToStaticMarkup(<SubmissionResults {...props} items={[]} busy />);
        expect(preparing).toContain("Preparing submission...");
        expect(preparing.match(/<sp-progress-circle/g)).toHaveLength(1);
        const saving = renderToStaticMarkup(<SubmissionResults {...props} items={[item]} busy />);
        expect(saving).toContain("Saving submission details...");
        expect(saving.match(/<sp-progress-circle/g)).toHaveLength(1);
        expect(render(item)).not.toContain("Saving submission details...");
    });

    it("renders three files in one card with one completed checklist and no repeated workflow steps", () => {
        const items = [1, 2, 3].map(index => ({ ...item, submissionId: `submission-${index}`, fileName: `Page-${index}.png` }));
        const html = renderToStaticMarkup(<SubmissionResults items={items} busy={false}
            projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com" onNewSubmission={() => {}} />);
        expect(html.match(/class="result-card"/g)).toHaveLength(1);
        expect(html.match(/aria-label="Submission steps"/g)).toHaveLength(1);
        expect(html.match(/class="submission-file-row complete"/g)).toHaveLength(3);
        expect(html.match(/data-state="complete"/g)).toHaveLength(4);
        for (const value of items) expect(html.split(value.fileName)).toHaveLength(2);
        expect(html).toContain("3 of 3 approvals created");
        expect(html).not.toContain('data-step="frame"');
    });

    it("keeps grouped progress active after one file fails without claiming group success", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[
            { ...item, submissionId: "failed", fileName: "Failed.png", phase: "failed", failedPhase: "uploading",
                document: undefined, approval: undefined, message: "Transfer rejected" },
            { ...item, submissionId: "uploading", fileName: "Uploading.png", phase: "uploading", document: undefined, approval: undefined },
            { ...item, submissionId: "pending", fileName: "Pending.png", phase: "pending", document: undefined, approval: undefined }
        ]} busy projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com" onNewSubmission={() => {}} />);
        expect(html.match(/class="result-card"/g)).toHaveLength(1);
        expect(html).toContain('data-step="upload" data-state="active"');
        expect(html).toContain('data-step="approval" data-state="pending"');
        expect(html.match(/<sp-progress-circle/g)).toHaveLength(1);
        expect(html).toContain("Transfer rejected");
        expect(html).toContain("0 of 3 approvals created");
        expect(html).not.toContain("Sent for approval");
    });

    it("does not mark a group complete or offer unsafe continuation when one approval outcome is unknown", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[
            { ...item, submissionId: "complete", fileName: "Complete.png" },
            { ...item, submissionId: "uncertain", fileName: "Uncertain.png", phase: "unknown", failedPhase: "requesting",
                approval: undefined, failureCode: "APPROVAL_OUTCOME_UNKNOWN", message: "Approval outcome unknown." }
        ]} busy={false} projectName="Campaign project" workfrontHost="example.my.workfront.adobe.com"
            onNewSubmission={() => {}} onContinueApproval={() => {}} />);
        expect(html).toContain('data-step="upload" data-state="complete"');
        expect(html).toContain('data-step="approval" data-state="unknown"');
        expect(html).toContain("1 of 2 approvals created");
        expect(html).toContain("Approval outcome unknown.");
        expect(html).not.toContain("Sent for approval");
        expect(html).not.toContain(">Continue approval</button>");
    });

    it("offers one group recall only when every file is known and every pending requester is authorized", () => {
        const contexts = [1, 2, 3].map(index => ({
            documentId: `document-${index}`, documentVersionId: `version-${index}`, projectId: "project",
            name: `Page-${index}.png`, version: "1", approvalExists: true, approvalGuid: `approval-${index}`,
            pending: true, canRecall: true, canAddVersion: false
        }));
        const group = {
            id: "group", sourceDocumentId: "source", projectId: "project", projectName: "Project",
            format: "png" as const, scope: "entireDocument" as const, pageCount: 3, revision: 1,
            files: contexts.map(context => ({
                artifactId: context.documentId, documentId: context.documentId, documentVersionId: context.documentVersionId,
                fileName: context.name, templateId: "template", submissionId: context.documentId
            }))
        };
        const props = { group, busy: false, onRecall: () => {} };
        const html = renderToStaticMarkup(<GroupRecallActions {...props} contexts={contexts} />);
        expect(html.match(/>Recall all approvals<\/button>/g)).toHaveLength(1);
        expect(html).not.toContain(">Recall Approval</button>");
        const unauthorized = [contexts[0], { ...contexts[1]!, canRecall: false }, contexts[2]];
        expect(renderToStaticMarkup(<GroupRecallActions {...props} contexts={unauthorized} />)).not.toContain("<button");
        expect(renderToStaticMarkup(<GroupRecallActions {...props} contexts={[contexts[0], undefined, contexts[2]]} />)).not.toContain("<button");
    });

    it("hides manual credentials by default and reveals them only in developer mode", () => {
        const props = { sdk: {} as AddOnSDKAPI, onConnect: vi.fn() };
        const normal = renderToStaticMarkup(<ConnectionSettings {...props} />);
        expect(normal).toContain(">Connect to Workfront</button>");
        expect(normal).not.toContain("Developer connection");
        expect(normal).not.toContain("Workfront access token");
        expect(normal).not.toContain("proxy action URL");
        const developer = renderToStaticMarkup(<ConnectionSettings {...props} developerMode />);
        expect(developer).toContain(">Connect to Workfront</button>");
        expect(developer).toContain("<summary>Developer connection</summary>");
        expect(developer).toContain("Workfront access token");
        expect(developer).toContain("Workfront proxy action URL");
        expect(developer).toContain("Approval proxy action URL");
    });

    it("offers a home action after a version update without implying another upload", () => {
        const props = {
            items: [item], workfrontHost: "example.my.workfront.adobe.com",
            projectName: "Campaign project", onBackToHome: () => {}
        };
        const html = renderToStaticMarkup(<SubmissionResults {...props} busy={false} />);
        expect(html).toContain(">Back to home</button>");
        expect(html).toContain("View the current version and approval status, or start a new review in another project.");
        expect(html).not.toContain("New submission");
        expect(html).not.toContain("Each submission creates new files");
        expect(renderToStaticMarkup(<SubmissionResults {...props} busy />)).not.toContain("Back to home");
    });

    it.each(["Bearer", "sessionID"] as const)("hides version controls without submission history for a %s connection", workfrontTokenType => {
        const html = renderToStaticMarkup(<SubmissionVersions sdk={{} as AddOnSDKAPI} settings={{
            workfrontHost: "example.my.workfront.adobe.com",
            workfrontProxyUrl: "https://example.adobeioruntime.net/workfront-proxy",
            proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType,
            invocationToken: "synthetic-invocation-token", imsOrgId: "synthetic@AdobeOrg"
        }} revision={0} onOpen={() => {}} onChanged={() => {}} />);
        expect(html).toBe("");
    });

    it("renders recall only for a pending approval whose requester was verified by the backend", () => {
        const context = {
            documentId: "document", documentVersionId: "version", name: "Campaign.png", projectId: "project",
            version: "2", approvalExists: true, approvalGuid: "approval", status: "in review",
            pending: true, canRecall: true, canAddVersion: false,
            blockedReason: "The current approval requester must recall approval before another version can be uploaded."
        };
        const html = renderToStaticMarkup(<VersionActions context={context} busy={false} onRecall={() => {}} />);
        expect(html).toContain("<strong>Workfront Version:</strong> 2<br/>");
        expect(html).toContain("<strong>Approval Status:</strong> in review");
        expect(html).toContain(`<p class="hint error">${context.blockedReason}</p>`);
        expect(html).toContain("Recall Approval");
        const otherUser = renderToStaticMarkup(<VersionActions context={{ ...context, canRecall: false }} busy={false} onRecall={() => {}} />);
        expect(otherUser).toContain("in review");
        expect(otherUser).not.toContain("Recall Approval");
        expect(renderToStaticMarkup(<VersionActions context={{ ...context, pending: false }} busy={false} onRecall={() => {}} />)).not.toContain("Recall Approval");
    });

    it("shows page-membership messaging only for multi-page updates and never promises document deletion", () => {
        expect(renderToStaticMarkup(<MultiPageNotice multiPage={false} />)).toBe("");
        const notice = renderToStaticMarkup(<MultiPageNotice multiPage />);
        expect(notice).toContain("Removed pages");
        expect(notice).toContain("will be kept");
        expect(notice).not.toContain("will be deleted");
        const aggregate = renderToStaticMarkup(<MultiPageNotice multiPage aggregate />);
        expect(aggregate).toContain("Earlier Workfront versions remain available");
        expect(aggregate).not.toContain("create new Workfront documents");
    });
    it("keeps unavailable and permission-hidden saved links without claiming confirmed deletion", () => {
        const missing = submissionLookupError(new IntegrationError("Resource or connector route not found.", "DOCUMENT_VERSION_NOT_FOUND"));
        expect(missing.text).toContain("may have been deleted");
        expect(missing.text).toContain("permissions");
        expect(missing.text).toContain("kept");
        expect(missing.error).toBeUndefined();
        expect(missing.details).toContain("connector route");
        const denied = submissionLookupError(new IntegrationError("Forbidden", "UPSTREAM_PERMISSION_DENIED"));
        expect(denied.text).toContain("kept");
        expect(denied.error).toBeUndefined();
        expect(submissionLookupError(new Error("Service unavailable"))).toEqual({ text: "Service unavailable", error: true });
    });

    it("shows a concise success receipt and document link without internal identifiers or failure warnings", () => {
        const html = render(item);
        expect(html).toContain("Sent for approval");
        expect(html).toContain("Campaign.mp4");
        expect(html).toContain("Campaign project");
        expect(html).toContain("Approval status: in review");
        expect(html).toContain("https://example.my.workfront.adobe.com/document/document-id/overview");
        expect(html).not.toContain("private-id");
        expect(html).not.toContain("Technical details");
        expect(html).not.toContain("avoid duplicates");
        expect(html).not.toContain("sp-progress-circle");
    });

    it("shows the retained project when the form mounts again after a submission", () => {
        const client = new WorkfrontClient({
            workfrontHost: "example.my.workfront.adobe.com",
            workfrontProxyUrl: "https://example.adobeioruntime.net/workfront-proxy",
            proxyUrl: "https://example.adobeioruntime.net/approval-proxy",
            workfrontToken: "synthetic-token", workfrontTokenType: "Bearer",
            invocationToken: "synthetic-invocation-token", imsOrgId: "synthetic@AdobeOrg"
        });
        const html = renderToStaticMarkup(<ProjectSearch client={client} value={{ ID: "project-id", name: "Campaign project" }}
            disabled={false} onChange={() => {}} />);
        expect(html).toContain('value="Campaign project"');
        expect(html).not.toContain("project-id");
    });

    it("keeps failure diagnostics in a closed disclosure and warns about uncertain writes", () => {
        const html = render({ ...item, phase: "unknown", approval: undefined, message: "Approval could not be confirmed." });
        expect(html).toContain("Confirmation needed");
        expect(html).toContain('role="alert"');
        expect(html).toContain("Document attached.");
        expect(html).toContain("avoid duplicates");
        expect(html).toMatch(/<details class="technical-details"><summary>Technical details/);
        expect(html).not.toContain("<details open");
        for (const id of ["submission", "transfer", "upload", "job", "request"]) {
            expect(html).toContain(`${id}-private-id`);
        }
        expect(html).not.toContain("Sent for approval");
        expect(html).not.toContain("sp-progress-circle");
    });

    it("does not offer another submission while an upload is in progress", () => {
        const html = render({ ...item, phase: "uploading", document: undefined, approval: undefined }, true);
        expect(html).toContain("Uploading to Workfront");
        expect(html).toContain("Keep this panel open");
        expect(html).toContain('<sp-progress-circle');
        expect(html).toContain('indeterminate=""');
        expect(html).toContain('label="Upload to Workfront in progress"');
        expect(html).not.toContain("New submission");
        expect(html).not.toContain("private-id");
    });

    it("shows export preparation without a mandatory Frame.io step and with exactly one active spinner", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[]} busy preparation="exporting"
            workfrontHost="example.my.workfront.adobe.com" projectName="Campaign project" onNewSubmission={() => {}} />);
        expect(html).toContain('data-step="validation" data-state="complete"');
        expect(html).toContain('data-step="export" data-state="active"');
        for (const step of ["upload", "approval"]) {
            expect(html).toContain(`data-step="${step}" data-state="pending"`);
        }
        expect(html.match(/<sp-progress-circle/g)).toHaveLength(1);
        expect(html).not.toContain('data-step="frame"');
        expect(html).not.toContain("Sent for approval");
        expect(html).not.toContain("New submission");
    });

    it("keeps the existing upload link in its completed step and stops at Frame.io without checking off approval", () => {
        const html = renderToStaticMarkup(<SubmissionResults items={[{
            ...item, phase: "failed", failedPhase: "waiting", failureCode: "FRAME_SYNC_NOT_READY",
            frameSyncStatus: null, approval: undefined, message: "Frame.io readiness is not confirmed."
        }]} busy={false} workfrontHost="example.my.workfront.adobe.com" projectName="Campaign project"
            onNewSubmission={() => {}} onContinueApproval={() => {}} />);
        expect(html).toContain('data-step="upload" data-state="complete"');
        expect(html).toContain('data-step="frame" data-state="failed"');
        expect(html).toContain('data-step="approval" data-state="pending"');
        expect(html.match(/View in Workfront/g)).toHaveLength(1);
        expect(html).toContain("Continue approval");
        expect(html).toContain("Not reported (null)");
        expect(html).not.toContain("sp-progress-circle");
    });

    it("does not offer continuation for an uncertain approval write and shows every step complete only on success", () => {
        const uncertain = renderToStaticMarkup(<SubmissionResults items={[{
            ...item, phase: "unknown", failedPhase: "requesting", failureCode: "APPROVAL_OUTCOME_UNKNOWN", approval: undefined
        }]} busy={false} workfrontHost="example.my.workfront.adobe.com" projectName="Campaign project"
            onNewSubmission={() => {}} onContinueApproval={() => {}} />);
        expect(uncertain).toContain('data-step="approval" data-state="unknown"');
        expect(uncertain).not.toContain(">Continue approval<");
        const success = render(item);
        expect(success.match(/data-state="complete"/g)).toHaveLength(4);
        expect(success).not.toContain('data-step="frame"');
        expect(success).not.toContain('data-state="active"');
    });

    it("shows a Frame.io wait only when Workfront required it, with exactly one spinner", () => {
        const waiting = render({ ...item, phase: "waiting", frameWaitRequired: true, approval: undefined }, true);
        expect(waiting).toContain('data-step="frame" data-state="active"');
        expect(waiting).toContain('data-step="approval" data-state="pending"');
        expect(waiting.match(/<sp-progress-circle/g)).toHaveLength(1);
        const resumed = render({ ...item, phase: "requesting", frameWaitRequired: true, approval: undefined }, true);
        expect(resumed).toContain('data-step="frame" data-state="complete"');
        expect(resumed).toContain('data-step="approval" data-state="active"');
        expect(resumed.match(/<sp-progress-circle/g)).toHaveLength(1);
        const complete = render({ ...item, frameWaitRequired: true });
        expect(complete).toContain("Sent for approval");
        expect(complete.match(/data-state="complete"/g)).toHaveLength(4);
        expect(complete).not.toContain('data-step="frame"');
    });
});
