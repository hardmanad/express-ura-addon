import type { ApprovalPath, ApprovalTemplate } from "../contracts/approvals";

export function buildApprovalPaths(template: ApprovalTemplate, submissionId: string): ApprovalPath[] {
    const paths = template.paths?.length ? template.paths :
        template.stages?.length ? [{
            name: template.name,
            stages: template.stages,
            structure: template.structure
        }] : [];
    if (!paths.length) throw new Error("This template has no approval stages.");

    const allIds = paths.flatMap(path => path.stages.map(stage => stage.stageId));
    if (new Set(allIds).size !== allIds.length) {
        throw new Error("This template contains duplicate stage identifiers.");
    }
    const idMap = new Map(allIds.map((id, index) => [id, `${submissionId}-s${index + 1}`]));
    return paths.map((path, pathIndex) => {
        const pathIds = new Set(path.stages.map(stage => stage.stageId));
        const structure = new Map(path.structure?.map(node => [node.stageId, node]));
        const remap = (ids: string[]) => ids.map(id => {
            const mapped = idMap.get(id);
            if (!mapped || !pathIds.has(id)) throw new Error("A template dependency refers outside its approval path.");
            return mapped;
        });
        const stages = path.stages.map(stage => {
            if (stage.participants.some(person => person.participantType !== "USER")) {
                throw new Error("This template contains a team. Frame.io approvals require individual participants.");
            }
            const dependency = structure.get(stage.stageId);
            const parentIds = stage.parentIds ?? dependency?.parentIds;
            if (path.stages.length > 1 && parentIds === undefined) {
                throw new Error("This multi-stage template has no explicit stage dependencies. It cannot be applied safely.");
            }
            const triggers = stage.triggers ?? dependency?.triggers;
            return {
                ...stage,
                stageId: idMap.get(stage.stageId)!,
                parentIds: remap(parentIds ?? []),
                customMessage: stage.customMessage ?? undefined,
                triggers: triggers?.map(trigger => ({
                    ...trigger,
                    parameters: trigger.parameters && {
                        ...trigger.parameters,
                        stages: trigger.parameters.stages && remap(trigger.parameters.stages)
                    }
                }))
            };
        });
        if (stages.filter(stage => stage.parentIds.length === 0).length !== 1) {
            throw new Error("Each approval path must have exactly one first stage.");
        }
        const visited = new Set<string>();
        let current = stages.find(stage => stage.parentIds.length === 0);
        while (current) {
            if (visited.has(current.stageId) || current.parentIds.length > 1) {
                throw new Error("The template's stages do not form a sequential path.");
            }
            visited.add(current.stageId);
            const children = stages.filter(stage => stage.parentIds.includes(current!.stageId));
            if (children.length > 1) throw new Error("Branching stages must be represented as separate approval paths.");
            current = children[0];
        }
        if (visited.size !== stages.length) throw new Error("The template contains disconnected or cyclic stages.");
        return { pathId: `${submissionId}-p${pathIndex + 1}`, name: path.name, stages };
    });
}
