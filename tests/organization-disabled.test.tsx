import React from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import { OrganizationDisabledView, OrganizationDeletionConsent } from "../src/components/OrganizationDisabled";

const consentInteraction = vi.hoisted(() => ({
    current: undefined as { confirmation: string; consent: boolean } | undefined,
    click: undefined as (() => void) | undefined
}));
vi.mock("react", async importOriginal => {
    const actual = await importOriginal<typeof import("react")>();
    return { ...actual, useState: <S,>(initial: S | (() => S)) => {
        if (!consentInteraction.current) return actual.useState(initial);
        return [typeof initial === "string" ? consentInteraction.current.confirmation : consentInteraction.current.consent, vi.fn()];
    } };
});

vi.mock("@swc-react/button", () => ({
    Button: ({ children, onClick, ...props }: React.PropsWithChildren<
        Omit<React.ButtonHTMLAttributes<HTMLButtonElement>, "onClick"> & { onClick?: () => void }
    >) => {
        if (React.Children.toArray(children).join("").includes("Delete organization and add-on data")) {
            consentInteraction.click = onClick;
        }
        return <button {...props} onClick={onClick}>{children}</button>;
    }
}));
vi.mock("@swc-react/progress-circle", () => ({ ProgressCircle: () => <span /> }));

const props = {
    host: "customer.my.workfront.adobe.com", organizationId: "1".repeat(24) + "@AdobeOrg",
    busy: false, onVerify: vi.fn(), onDelete: vi.fn(), onRefresh: vi.fn(), onLeave: vi.fn()
};

describe("disabled organization screens", () => {
    it("deletes through an explicit click without a native form submission in the Express sandbox", () => {
        const onDelete = vi.fn();
        consentInteraction.current = { confirmation: props.host, consent: true };
        try {
            const html = renderToStaticMarkup(<OrganizationDeletionConsent {...props} onDelete={onDelete} />);
            expect(html).not.toContain("<form");
            expect(html).toMatch(/<button[^>]*type="button"[^>]*>Delete organization and add-on data/);
            expect(html).not.toMatch(/<button[^>]*disabled[^>]*>Delete organization and add-on data/);
            expect(consentInteraction.click).toBeTypeOf("function");
            consentInteraction.click!();
            expect(onDelete).toHaveBeenCalledOnce();
        } finally { consentInteraction.current = undefined; consentInteraction.click = undefined; }
    });

    it.each([
        { confirmation: props.host, consent: false, busy: false },
        { confirmation: "another.my.workfront.adobe.com", consent: true, busy: false },
        { confirmation: ` ${props.host}`, consent: true, busy: false },
        { confirmation: props.host, consent: true, busy: true }
    ])("keeps click-time deletion safeguards for $confirmation, consent=$consent, busy=$busy", value => {
        const onDelete = vi.fn();
        consentInteraction.current = value;
        try {
            const html = renderToStaticMarkup(<OrganizationDeletionConsent {...props} busy={value.busy} onDelete={onDelete} />);
            expect(html).toMatch(/<button[^>]*disabled[^>]*>Delete organization and add-on data/);
            expect(consentInteraction.click).toBeTypeOf("function");
            consentInteraction.click!();
            expect(onDelete).not.toHaveBeenCalled();
        } finally { consentInteraction.current = undefined; consentInteraction.click = undefined; }
    });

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
        expect(html).toContain("Your earlier removal confirmation is saved");
        expect(html).not.toContain("keep its add-on data");
        expect(html).not.toContain("Finish removal setup");
        expect(html).not.toContain("capabilities outstanding");
        expect(html).not.toContain("Delete organization and add-on data");
        expect(html).not.toContain("Organization removed from this add-on");
    });

    it("shows confirmed completion without mutating customer content or old Express references", () => {
        const html = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported job={{
            jobId: "550e8400-e29b-41d4-a716-446655440000", status: "complete", phase: "completed",
            message: "Complete", blockers: [], retryAllowed: false
        }} />);
        expect(html).toContain("Organization removed from this add-on");
        expect(html).toContain("Start new customer setup");
        expect(html).toContain("were not edited");
        expect(html).not.toContain("continue removal");
        expect(html).not.toContain("Delete organization and add-on data");
    });

    it("acknowledges scheduled removal without technical stages, refresh or further confirmation controls", () => {
        const html = renderToStaticMarkup(<OrganizationDisabledView {...props} systemAdmin supported job={{
            jobId: "550e8400-e29b-41d4-a716-446655440000", status: "blocked", phase: "draining_work",
            message: "Your organization's add-on account has been deleted. Its stored integration data is scheduled for removal within 24 hours. You can close the add-on; no further sign-in or confirmation is needed.",
            blockers: ["EXECUTIONS_DRAINING"], retryAllowed: false, automatic: true, removeBy: "2026-12-19T16:30:00.000Z"
        }} />);
        expect(html).toContain("Organization add-on account deleted");
        expect(html).toContain("within 24 hours");
        expect(html).toContain("no further sign-in or confirmation is needed");
        expect(html).toContain("Return to sign in");
        expect(html).not.toContain("Refresh removal status");
        expect(html).not.toContain("Finish removal setup");
        expect(html).not.toContain("Sign in and continue removal");
        expect(html).not.toContain("Delete organization and add-on data");
        expect(html).not.toContain("Stage:");
        expect(html).not.toContain("executions draining");
    });

    it("requires consent for unclaimed jobs but can schedule previously confirmed cleanup during a safety wait", () => {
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
        expect(locked).not.toContain("Finish removal setup");
        expect(locked).not.toContain("Delete organization and add-on data");
        expect(locked).not.toContain("Refresh status before retrying");
    });
});
