import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { OrganizationDisabledView, OrganizationDeletionConsent } from "../src/components/OrganizationDisabled";

vi.mock("@swc-react/button", () => ({
    Button: ({ children, ...props }: React.PropsWithChildren<React.ButtonHTMLAttributes<HTMLButtonElement>>) =>
        <button {...props}>{children}</button>
}));
vi.mock("@swc-react/progress-circle", () => ({ ProgressCircle: () => <span /> }));

const props = {
    host: "customer.my.workfront.adobe.com", organizationId: "1".repeat(24) + "@AdobeOrg",
    busy: false, onVerify: vi.fn(), onDelete: vi.fn(), onContinue: vi.fn(), onRefresh: vi.fn(), onLeave: vi.fn()
};

describe("disabled organization screens", () => {
    it("blocks regular users without deletion controls or normal integration actions", () => {
        const html = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin={false} />);
        expect(html).toContain("Your organization has been disabled");
        expect(html).toContain("Contact your Workfront system administrator");
        expect(html).not.toContain("Delete organization");
        expect(html).not.toContain("verify administrator access");
        expect(html).not.toContain("Submit for approval");
        expect(html).not.toContain("Register this Workfront connection");
    });

    it("does not infer administrator privileges from a suspension error", () => {
        const html = renderToStaticMarkup(<OrganizationDisabledView {...props} />);
        expect(html).toContain("Sign in to verify administrator access");
        expect(html).not.toContain("Delete organization");
    });

    it("offers a destructive confirmation only to verified admins when the backend capability is ready", () => {
        const html = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported />);
        expect(html).toContain("leave the organization disabled");
        expect(html).toContain("all users in your organization");
        expect(html).toContain("No Express files, Workfront documents");
        expect(html).toContain("30 days");
        expect(html).toMatch(/<button[^>]*disabled[^>]*>Delete organization and add-on data/);
        const unavailable = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported={false} />);
        expect(unavailable).toContain("Deletion is not currently available");
        expect(unavailable).not.toContain("Delete organization and add-on data");
    });

    it("keeps running/blocked cleanup distinct from completion and does not offer a replacement deletion", () => {
        const html = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported job={{
            jobId: "550e8400-e29b-41d4-a716-446655440000", status: "blocked", phase: "draining_work",
            message: "Waiting for existing upload permissions to expire.", blockers: ["CAPABILITIES_OUTSTANDING"], retryAllowed: true
        }} />);
        expect(html).toContain("Removal has not completed");
        expect(html).toContain("Leaving this screen does not cancel it");
        expect(html).not.toContain("keep its add-on data");
        expect(html).toContain("Sign in and continue removal");
        expect(html).toContain("capabilities outstanding");
        expect(html).not.toContain("Delete organization and add-on data");
        expect(html).not.toContain("Organization removed from this add-on");
    });

    it("shows confirmed completion without mutating customer content or old Express references", () => {
        const html = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported job={{
            jobId: "550e8400-e29b-41d4-a716-446655440000", status: "complete", phase: "completed",
            message: "Complete", blockers: [], retryAllowed: false
        }} />);
        expect(html).toContain("Organization removed from this add-on");
        expect(html).toContain("Return to sign in");
        expect(html).toContain("were not edited");
        expect(html).not.toContain("continue removal");
        expect(html).not.toContain("Delete organization and add-on data");
    });

    it("requires explicit consent to adopt an unclaimed job and respects backend continuation locks", () => {
        const job = {
            jobId: "550e8400-e29b-41d4-a716-446655440000", status: "blocked" as const,
            phase: "draining_work" as const, message: "Existing unclaimed request", blockers: [], retryAllowed: true
        };
        const unclaimed = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported
            consentRequired job={job} />);
        expect(unclaimed).toContain("Delete organization and add-on data");
        expect(unclaimed).not.toContain("Sign in and continue removal");
        const locked = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported
            consentRequired={false} job={{ ...job, retryAllowed: false }} />);
        expect(locked).not.toContain("Sign in and continue removal");
        expect(locked).not.toContain("Delete organization and add-on data");
        expect(locked).toContain("Refresh status before retrying");
    });
});
