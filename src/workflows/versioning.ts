import type { ApprovalTemplate } from "../contracts/approvals";
import { isPageExport, type GroupFile, type SubmissionGroup, type VersionContext } from "../contracts/versioning";
import type { ApprovalProxyClient } from "../services/approval-proxy";
import type { ExportFile } from "../services/express";
import { errorMessage, IntegrationError } from "../services/http";
import type { VersioningClient } from "../services/versioning";
import type { VersionGroups } from "../services/receipts";
import type { WorkfrontClient } from "../services/workfront";
import { approveAttachedDocument, type SubmissionItem } from "./submit";
import { buildApprovalPaths } from "./approval-paths";
import type { ConnectionSettings } from "../config";
import { startTiming, time } from "../services/timing";

export interface VersionPlanItem {
    artifactId: string;
    pageId?: string;
    previous?: GroupFile;
}

export function canRecallTogether(contexts: (VersionContext | undefined)[]): boolean {
    return contexts.some(context => context?.pending) && contexts.every(context =>
        context && (context.pending ? context.canRecall && Boolean(context.approvalGuid) : context.canAddVersion));
}

export async function recallGroupApprovals(options: {
    group: SubmissionGroup;
    expected: VersionContext[];
    versions: Pick<VersioningClient, "getGroup" | "context" | "recall">;
    ensureCurrent: () => Promise<void>;
}) {
    const { group, expected, versions, ensureCurrent } = options;
    let failure: string | undefined;
    const contexts: Record<string, VersionContext> = {};
    const errors: Record<string, string> = {};
    const checkGroup = async () => {
        await ensureCurrent();
        const fresh = await versions.getGroup(group.id);
        const known = new Set([...fresh.files, ...(fresh.excluded ?? [])].map(file => file.documentId));
        if (fresh.revision !== group.revision || fresh.sourceDocumentId !== group.sourceDocumentId ||
            (fresh.attempt && fresh.attempt.state !== "completed") ||
            !expected.length || new Set(expected.map(context => context.documentId)).size !== expected.length ||
            fresh.files.some(file => !expected.some(context => context.documentId === file.documentId)) ||
            expected.some(context => !known.has(context.documentId))) {
            throw new Error("This submission changed or has an unfinished update. Refresh the whole submission before recalling approval.");
        }
    };
    try {
        await checkGroup();
        const pending: VersionContext[] = [];
        for (const previous of expected) {
            await ensureCurrent();
            const current = await versions.context(previous.documentId);
            if (current.projectId !== group.projectId || current.documentVersionId !== previous.documentVersionId ||
                (current.pending && (!previous.pending || current.approvalGuid !== previous.approvalGuid))) {
                throw new Error("A file's version or approval changed. Refresh the whole submission before recalling approval.");
            }
            if (current.pending) {
                if (!current.canRecall || !current.approvalGuid) {
                    throw new Error("You must be the current requester of every pending approval to recall this submission.");
                }
                pending.push(current);
            } else if (!current.canAddVersion) {
                throw new Error("A file has a change that needs confirmation. No approvals were recalled.");
            }
        }
        for (const context of pending) {
            await checkGroup();
            await ensureCurrent();
            await versions.recall(context, crypto.randomUUID());
        }
    } catch (error) {
        failure = errorMessage(error);
    }
    for (const previous of expected) {
        try {
            await ensureCurrent();
            const current = await versions.context(previous.documentId);
            contexts[current.documentId] = current;
            if (!failure && (current.documentVersionId !== previous.documentVersionId || current.pending || !current.canAddVersion)) {
                failure = "Not every file is confirmed ready for a new version. Refresh the submission before continuing.";
            }
        } catch (error) {
            errors[previous.documentId] = errorMessage(error);
            failure ??= "Some file statuses could not be confirmed. Refresh the whole submission before continuing.";
        }
    }
    return { contexts, errors, failure };
}

export function planVersionUpdate(group: SubmissionGroup, pageIds: string[]): {
    included: VersionPlanItem[]; removed: GroupFile[];
} {
    if (new Set(pageIds).size !== pageIds.length || pageIds.some(id => !id)) throw new Error("Express returned ambiguous page identifiers.");
    if (!isPageExport(group.format)) {
        if (group.files.length > 1) throw new Error("An aggregate export cannot replace multiple Workfront documents.");
        const previous = group.files[0];
        const pageId = group.scope === "currentPage" ? previous?.pageId ?? pageIds[0] : undefined;
        if (group.scope === "currentPage" && (!pageId || !pageIds.includes(pageId))) throw new Error("The linked source page was removed. Use New submission.");
        return { included: [{ artifactId: previous?.artifactId ?? crypto.randomUUID(), previous, ...(pageId ? { pageId } : {}) }], removed: [] };
    }
    if (group.files.some(file => !file.pageId)) throw new Error("Confirm the source page mappings before uploading versions.");
    let selected = pageIds;
    if (group.scope === "currentPage" && group.files.length) {
        const original = group.files[0]!.pageId!;
        if (!pageIds.includes(original)) throw new Error("The linked source page was removed. Use New submission or explicitly set up a different mapping.");
        selected = [original];
    }
    return {
        included: selected.map(pageId => {
            const previous = group.files.find(file => file.pageId === pageId) ?? group.excluded?.find(file => file.pageId === pageId);
            return { artifactId: previous?.artifactId ?? crypto.randomUUID(), pageId, previous };
        }),
        removed: group.files.filter(file => !selected.includes(file.pageId!))
    };
}

interface VersionOptions {
    group: SubmissionGroup;
    plan: ReturnType<typeof planVersionUpdate>;
    files: ExportFile[];
    templates: Record<string, ApprovalTemplate>;
    versions: Pick<VersioningClient, "context" | "saveGroup">;
    groups: Pick<VersionGroups, "remember">;
    workfrontHost: string;
    tenantConnection?: ConnectionSettings["tenantConnection"];
    uploadConcurrency?: number;
    workfront: Pick<WorkfrontClient, "uploadDocument">;
    approvals: Pick<ApprovalProxyClient, "createApproval" | "getApproval">;
    onUpdate: (items: SubmissionItem[]) => void;
    onDocumentAttached: (item: SubmissionItem) => Promise<void>;
}

function uploadEntries(group: SubmissionGroup, plan: VersionOptions["plan"]) {
    return plan.included.filter(entry => {
        const state = group.attempt?.items.find(item => item.artifactId === entry.artifactId)?.state;
        return state === undefined || state === "pending";
    });
}

async function validateUpdate(options: VersionOptions, group: SubmissionGroup) {
    concurrencyLimit(options.uploadConcurrency);
    for (const entry of options.plan.included) {
        buildApprovalPaths(options.templates[entry.artifactId]!, crypto.randomUUID());
    }
    for (const entry of uploadEntries(group, options.plan)) {
        if (!entry.previous) continue;
        const context = await options.versions.context(entry.previous.documentId);
        if (context.documentVersionId !== entry.previous.documentVersionId || !context.canAddVersion) {
            throw new Error(context.blockedReason ?? "A target version changed. Refresh and review the update.");
        }
    }
}

function concurrencyLimit(value = 1) {
    if (!Number.isInteger(value) || value < 1 || value > 50) throw new Error("Upload concurrency must be an integer between 1 and 50.");
    return value;
}

export async function submitVersionGroup(options: VersionOptions): Promise<SubmissionGroup> {
    let group = options.group;
    if (group.attempt && group.attempt.state !== "completed") throw new Error("Resolve the previous partial update before starting another upload.");
    await validateUpdate(options, { ...group, attempt: undefined });
    if (options.files.length !== options.plan.included.length || !options.files.length) throw new Error("The exported file count changed. Review the update again.");
    const files = options.plan.included.map((entry, index) => fileFor(options, entry, index));
    const items: SubmissionItem[] = options.plan.included.map((entry, index) => ({
        submissionId: crypto.randomUUID(), fileName: files[index]!.name, phase: "pending"
    }));
    group = await options.versions.saveGroup({
        ...group,
        attempt: { id: crypto.randomUUID(), state: "running", items: items.map((item, index) => ({
            artifactId: options.plan.included[index]!.artifactId, submissionId: item.submissionId,
            fileName: item.fileName,
            ...(options.plan.included[index]!.pageId ? { pageId: options.plan.included[index]!.pageId } : {}),
            templateId: options.templates[options.plan.included[index]!.artifactId]!.templateId,
            state: options.tenantConnection && index < concurrencyLimit(options.uploadConcurrency) ? "uploading" : "pending"
        })) }
    });
    await options.groups.remember(group, options.workfrontHost, options.tenantConnection);
    const result = await runVersionGroup(options, group);
    if (options.tenantConnection && result.attempt?.state === "completed") {
        await options.groups.remember(result, options.workfrontHost, options.tenantConnection);
    }
    return result;
}

function fileFor(options: VersionOptions, entry: VersionPlanItem, index: number) {
    const file = isPageExport(options.group.format)
        ? options.files.find(file => file.pageId === entry.pageId) : options.files[index];
    if (!file || !options.templates[entry.artifactId]) throw new Error("A source page or approval template is missing.");
    return file;
}

export async function resumeVersionGroup(options: Omit<VersionOptions, "plan" | "files"> & {
    versions: VersionOptions["versions"] & Pick<VersioningClient, "operation">;
    exportRemaining: (entries: VersionPlanItem[]) => Promise<ExportFile[]>;
}): Promise<SubmissionGroup> {
    let group = options.group;
    if (!group.attempt || group.attempt.state === "completed") throw new Error("There is no unfinished update.");
    if (options.tenantConnection) await options.groups.remember(group, options.workfrontHost, options.tenantConnection);
    for (const entry of group.attempt.items) {
        if (entry.state === "pending" || entry.state === "submitted") continue;
        let operation;
        try { operation = await options.versions.operation(entry.submissionId); }
        catch (error) {
            if (entry.state !== "failed" || !(error instanceof IntegrationError) || error.code !== "VERSION_OPERATION_NOT_FOUND") throw error;
        }
        if (!operation || operation.state === "rejected") {
            if (entry.state !== "failed") throw new Error("An attachment outcome is still uncertain. No file was uploaded again.");
            group = { ...group, attempt: { ...group.attempt!, items: group.attempt!.items.map(item =>
                item.artifactId === entry.artifactId ? { ...item, submissionId: crypto.randomUUID(), state: "pending" } : item) } };
            continue;
        }
        if (operation.state !== "completed" || !operation.result || !("ID" in operation.result)) {
            throw new Error("An attachment outcome is still uncertain. No file was uploaded again.");
        }
        const document = operation.result;
        const context = await options.versions.context(document.ID);
        if (context.documentVersionId !== document.currentVersionID) throw new Error("An uploaded version is no longer current. Check Workfront before continuing.");
        const file: GroupFile = {
            artifactId: entry.artifactId, ...(entry.pageId ? { pageId: entry.pageId } : {}),
            submissionId: entry.submissionId, templateId: entry.templateId, fileName: entry.fileName,
            documentId: document.ID, documentVersionId: document.currentVersionID
        };
        group = { ...group, files: [...group.files.filter(saved => saved.artifactId !== entry.artifactId), file],
            attempt: { ...group.attempt!, items: group.attempt!.items.map(item =>
                item.artifactId === entry.artifactId ? { ...item, state: "attached" } : item) } };
    }
    const included = group.attempt!.items.map(item => ({
        artifactId: item.artifactId, ...(item.pageId ? { pageId: item.pageId } : {}),
        previous: group.files.find(file => file.artifactId === item.artifactId) ??
            group.excluded?.find(file => file.artifactId === item.artifactId)
    }));
    const plan = { included, removed: group.files.filter(file => !included.some(entry => entry.artifactId === file.artifactId)) };
    const pending = uploadEntries(group, plan);
    const files = pending.length ? await options.exportRemaining(pending) : [];
    const next = { ...options, group, plan, files };
    if (files.length !== pending.length) throw new Error("The remaining export count changed. No files were uploaded.");
    pending.forEach((entry, index) => fileFor(next, entry, index));
    await validateUpdate(next, group);
    group = await options.versions.saveGroup({ ...group, attempt: { ...group.attempt!, state: "running" } });
    const result = await runVersionGroup(next, group);
    if (options.tenantConnection && result.attempt?.state === "completed") {
        await options.groups.remember(result, options.workfrontHost, options.tenantConnection);
    }
    return result;
}

async function runVersionGroup(options: VersionOptions, initial: SubmissionGroup): Promise<SubmissionGroup> {
    let group = initial;
    const pending = options.tenantConnection ? options.plan.included.filter(entry =>
        !["attached", "submitted"].includes(group.attempt!.items.find(item => item.artifactId === entry.artifactId)!.state))
        : uploadEntries(group, options.plan);
    const previouslyAttached = new Set(initial.attempt!.items.filter(entry => entry.state === "attached").map(entry => entry.submissionId));
    const items: SubmissionItem[] = group.attempt!.items.map(entry => {
        const file = group.files.find(file => file.submissionId === entry.submissionId);
        return {
            submissionId: entry.submissionId, fileName: entry.fileName,
            phase: entry.state === "submitted" ? "submitted" : entry.state === "attached" ? "attached" : "pending",
            ...(file ? { document: { ID: file.documentId, currentVersionID: file.documentVersionId, name: file.fileName } } : {})
        };
    });
    const publish = () => options.onUpdate(items.map(item => ({ ...item })));
    const completedGroup = (value: SubmissionGroup): SubmissionGroup => ({
        ...value,
        files: options.plan.included.map(entry => value.files.find(file => file.artifactId === entry.artifactId)!),
        excluded: [...(value.excluded ?? []), ...options.plan.removed].filter((file, index, history) =>
            !options.plan.included.some(entry => entry.artifactId === file.artifactId) &&
            history.findIndex(other => other.artifactId === file.artifactId) === index),
        attempt: { ...value.attempt!, state: "completed" }
    });
    async function saveFailure(item: SubmissionItem, error: unknown, failedPhase: "uploading" | "requesting", approvalRequested = false) {
        item.failedPhase = item.phase === "waiting" ? "waiting" : failedPhase;
        item.phase = error instanceof IntegrationError && error.reconciliationRequired ? "unknown" : "failed";
        item.message = errorMessage(error);
        item.failureCode = error instanceof IntegrationError ? error.code : undefined;
        item.requestId = error instanceof IntegrationError ? error.requestId : undefined;
        publish();
        group = {
            ...group, attempt: { ...group.attempt!, state: "partial", items: group.attempt!.items.map(saved =>
                saved.submissionId !== item.submissionId ? saved : item.document
                    ? { ...saved, state: "attached", approvalUncertain: approvalRequested
                        ? !(error instanceof IntegrationError) || error.reconciliationRequired : saved.approvalUncertain }
                    : { ...saved, state: item.phase === "unknown" ? "unknown" : "failed" }) }
        };
        try {
            group = await options.versions.saveGroup(group);
        } catch (progressError) {
            item.receiptWarning = `Saved progress also needs checking. ${errorMessage(progressError)}`;
            publish();
        }
        return group;
    }
    async function requestApproval(index: number, beforeCreate: () => Promise<void>) {
        const item = items[index]!;
        const template = options.templates[options.plan.included[index]!.artifactId]!;
        if (!item.document) throw new Error("The confirmed Workfront version is missing.");
        item.phase = "requesting";
        publish();
        const existing = previouslyAttached.has(item.submissionId) ? await options.approvals.getApproval(item.document.currentVersionID) : undefined;
        if (existing?.approvalExists) {
            if (existing.templateId !== template.templateId) throw new Error("A different approval workflow now exists. It was not changed.");
            item.phase = "submitted";
            return;
        }
        if (group.attempt!.items[index]!.approvalUncertain) throw new IntegrationError(
            "The earlier approval outcome is still unknown. No approval request was repeated.", "APPROVAL_OUTCOME_UNKNOWN", true);
        await beforeCreate();
        await approveAttachedDocument(item, template, options.approvals, publish);
    }
    publish();
    type UploadOutcome = { index: number; finish: ReturnType<typeof startTiming> } & (
        { ok: true; document: NonNullable<SubmissionItem["document"]> } | { ok: false; error: unknown }
    );
    const active = new Map<number, Promise<UploadOutcome>>();
    type ApprovalOutcome = { kind: "approval"; index: number; approvalRequested: boolean } & (
        { ok: true } | { ok: false; error: unknown }
    );
    const activeApprovals = new Map<number, Promise<ApprovalOutcome>>();
    const approvalQueue = options.tenantConnection ? items.flatMap((item, index) =>
        group.attempt!.items[index]!.state === "attached" ? [index] : []) : [];
    const limit = concurrencyLimit(options.uploadConcurrency);
    let nextIndex = 0;
    let stopped = false;
    // Only this coordinator writes checkpoints and receipts; provider requests return outcomes.
    while (active.size || activeApprovals.size || (!stopped && (nextIndex < items.length || approvalQueue.length))) {
        while (!stopped && activeApprovals.size < 2 && approvalQueue.length) {
            const index = approvalQueue.shift()!;
            let approvalRequested = false;
            activeApprovals.set(index, requestApproval(index, async () => { approvalRequested = true; }).then(
                (): ApprovalOutcome => ({ kind: "approval", index, approvalRequested, ok: true }),
                (error: unknown): ApprovalOutcome => {
                    stopped = true;
                    return { kind: "approval", index, approvalRequested, ok: false, error };
                }
            ));
        }
        while (!stopped && active.size < limit && nextIndex < items.length) {
            const index = nextIndex++;
            const item = items[index]!;
            const entry = options.plan.included[index]!;
            const savedItem = group.attempt!.items[index]!;
            if (savedItem.state === "submitted" || savedItem.state === "attached") continue;
            const timing = { groupId: group.id, submissionId: item.submissionId };
            const finish = startTiming("submission.file-upload-stage", timing);
            try {
                if (!options.tenantConnection || savedItem.state !== "uploading") {
                    group = await options.versions.saveGroup({
                        ...group, attempt: { ...group.attempt!, items: group.attempt!.items.map(saved =>
                            saved.submissionId === item.submissionId ? { ...saved, state: "uploading" } : saved) }
                    });
                }
                if (stopped) {
                    if (options.tenantConnection) group = { ...group, attempt: { ...group.attempt!, items: group.attempt!.items.map(saved =>
                        saved.submissionId === item.submissionId ? { ...saved, state: "pending" } : saved) } };
                    break;
                }
                item.phase = "uploading";
                publish();
                const file = fileFor(options, entry, pending.findIndex(value => value.artifactId === entry.artifactId));
                const upload = time("upload.total", () => options.workfront.uploadDocument(group.projectId, file.blob, item.fileName, {
                    submissionId: item.submissionId, operationId: item.submissionId,
                    ...(entry.previous ? { target: { documentId: entry.previous.documentId, documentVersionId: entry.previous.documentVersionId } } : {}),
                    onUpdate: upload => { item.upload = upload; publish(); }
                }), { ...timing, sizeBytes: file.blob.size });
                active.set(index, upload.then(
                    (document): UploadOutcome => ({ index, finish, ok: true, document }),
                    (error: unknown): UploadOutcome => { stopped = true; return { index, finish, ok: false, error }; }
                ));
            } catch (error) {
                stopped = true;
                finish("error", error);
                await saveFailure(item, error, "uploading");
            }
        }
        if (!active.size && !activeApprovals.size) break;
        const outcome = await Promise.race([...active.values(), ...activeApprovals.values()]);
        if ("kind" in outcome) {
            activeApprovals.delete(outcome.index);
            const item = items[outcome.index]!;
            if (outcome.ok) {
                group = { ...group, attempt: { ...group.attempt!, items: group.attempt!.items.map(saved =>
                    saved.submissionId === item.submissionId ? { ...saved, state: "submitted", approvalUncertain: false } : saved) } };
                publish();
            } else {
                await saveFailure(item, outcome.error, "requesting", outcome.approvalRequested);
            }
            continue;
        }
        active.delete(outcome.index);
        const item = items[outcome.index]!;
        const entry = options.plan.included[outcome.index]!;
        const template = options.templates[entry.artifactId]!;
        try {
            if (!outcome.ok) throw outcome.error;
            item.document = outcome.document;
            const confirmed: GroupFile = {
                artifactId: entry.artifactId, ...(entry.pageId ? { pageId: entry.pageId } : {}),
                documentId: item.document.ID, documentVersionId: item.document.currentVersionID,
                fileName: item.fileName, templateId: template.templateId, submissionId: item.submissionId
            };
            const attempt = group.attempt!;
            const attached: SubmissionGroup = {
                ...group, files: [...group.files.filter(file => file.artifactId !== entry.artifactId), confirmed],
                attempt: { ...attempt, items: attempt.items.map(saved => saved.submissionId === item.submissionId
                    ? { ...saved, state: "attached", documentId: confirmed.documentId, documentVersionId: confirmed.documentVersionId } : saved) }
            };
            group = options.tenantConnection ? attached : await options.versions.saveGroup(attached);
            try { await options.onDocumentAttached(item); } catch (error) {
                item.receiptWarning = `Version attached, but its Express receipt could not be saved. ${errorMessage(error)}`;
            }
            item.phase = "attached";
            if (options.tenantConnection) approvalQueue.push(outcome.index);
            publish();
            outcome.finish("success");
        } catch (error) {
            stopped = true;
            outcome.finish("error", error);
            await saveFailure(item, error, "uploading");
        }
    }
    if (options.tenantConnection) {
        try {
            return await options.versions.saveGroup(stopped
                ? { ...group, attempt: { ...group.attempt!, state: "partial" } } : completedGroup(group));
        } catch (error) {
            return saveFailure(items.at(-1)!, error, "requesting", !stopped);
        }
    }
    if (stopped) return group;
    for (const [index, item] of items.entries()) {
        const savedItem = group.attempt!.items[index]!;
        if (savedItem.state === "submitted") continue;
        let approvalRequested = false;
        try {
            await requestApproval(index, async () => {
                group = await options.versions.saveGroup({
                    ...group, attempt: { ...group.attempt!, items: group.attempt!.items.map(saved =>
                        saved.submissionId === item.submissionId ? { ...saved, approvalUncertain: true } : saved) }
                });
                approvalRequested = true;
            });
            const submitted: SubmissionGroup = {
                ...group, attempt: { ...group.attempt!, items: group.attempt!.items.map(saved =>
                    saved.submissionId === item.submissionId ? { ...saved, state: "submitted", approvalUncertain: false } : saved) }
            };
            const complete = submitted.attempt!.items.every(saved => saved.state === "submitted");
            group = await options.versions.saveGroup(complete ? completedGroup(submitted) : submitted);
        } catch (error) {
            return saveFailure(item, error, "requesting", approvalRequested);
        }
        publish();
    }
    return group.attempt!.state === "completed" ? group : options.versions.saveGroup(completedGroup(group));
}
