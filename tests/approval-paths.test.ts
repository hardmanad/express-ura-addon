import { describe, expect, it } from "vitest";
import { approvalTemplateSchema } from "../src/contracts/approvals";
import { buildApprovalPaths } from "../src/workflows/approval-paths";

function template(overrides: object = {}) {
    return approvalTemplateSchema.parse({
        templateId: "template-1",
        name: "Review",
        paths: [{
            name: "Legal",
            stages: [
                { stageId: "first", name: "Initial", participants: [
                    { participantId: "user-1", participantType: "USER", participantRole: "reviewer" }
                ], deadlineBusinessDays: 2 },
                { stageId: "last", name: "Final", participants: [
                    { participantId: "user-2", participantType: "USER", participantRole: "approver" }
                ] }
            ],
            structure: [
                { stageId: "first", parentIds: [], triggers: [{ type: "activation", when: "onCreate" }] },
                { stageId: "last", parentIds: ["first"], triggers: [{
                    type: "activation", when: "onStagesComplete", parameters: {
                        stages: ["first"], allowedDecisions: ["reviewed"]
                    }
                }] }
            ]
        }],
        ...overrides
    });
}

describe("approval template preparation", () => {
    it("preserves deadlines and remaps dependencies and trigger references without mutating the template", () => {
        const source = template();
        const result = buildApprovalPaths(source, "submission");
        expect(result[0]?.stages[0]?.deadlineBusinessDays).toBe(2);
        expect(result[0]?.stages[1]?.parentIds).toEqual(["submission-s1"]);
        expect(result[0]?.stages[1]?.triggers?.[0]?.parameters?.stages).toEqual(["submission-s1"]);
        expect(source.paths?.[0]?.stages[0]?.stageId).toBe("first");
        expect(buildApprovalPaths(source, "submission")).toEqual(result);
    });

    it("refuses ambiguous multi-stage ordering rather than flattening the workflow", () => {
        const source = template();
        if (source.paths?.[0]) source.paths[0].structure = [];
        expect(() => buildApprovalPaths(source, "submission")).toThrow("explicit stage dependencies");
    });

    it("preserves captured tenant configuration when preparing creation paths", () => {
        const config = { isPrivate: false, deadlineCalculateOn: 1, readOnlyOnApply: false };
        const source = template({
            paths: [{
                pathId: "template-path", name: "Review",
                stages: [{
                    stageId: "review", name: "Review", config,
                    participants: [{ participantId: "user", participantType: "USER", participantRole: "approver" }]
                }],
                structure: [{ stageId: "review", parentIds: [] }]
            }]
        });
        const result = buildApprovalPaths(source, "submission");
        expect(result[0]?.stages[0]?.config).toEqual(config);
        expect(result[0]?.stages[0]?.stageId).toBe("submission-s1");
    });

    it("rejects team participants on the Frame.io workflow", () => {
        const source = template();
        const participant = source.paths?.[0]?.stages[0]?.participants[0];
        if (participant) participant.participantType = "TEAMOB";
        expect(() => buildApprovalPaths(source, "submission")).toThrow("individual participants");
    });

    it("rejects unsupported stage behavior instead of silently removing it", () => {
        expect(() => template({
            stages: [{
                stageId: "stage", name: "Review", requiredDecisions: 2,
                participants: [{ participantId: "user", participantType: "USER", participantRole: "approver" }]
            }]
        })).toThrow();
    });
});
