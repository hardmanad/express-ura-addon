import addOnSandboxSdk from "add-on-sdk-document-sandbox";
import { editor } from "express-document-sdk";
import { mergeReceipt, reconnectReceipts, parseReceipts, RECEIPT_KEY, sameReceipt, receiptMatchesConnection, serializeReceipts, isReceiptReference, isReceiptConnection, utf8Size, type ReceiptApi } from "./contracts/receipts";
import { GROUPS_KEY, parseGroupReferences, serializeGroupReferences, type GroupReferenceApi } from "./contracts/versioning";

const api: ReceiptApi & GroupReferenceApi = {
    forgetPreviousDocumentLink(context, currentConnection, targets, expectedGroups) {
        const root = editor.documentRoot;
        if (root.id !== context.rootId) throw new Error("The Express document changed before its previous link could be forgotten.");
        if (!isReceiptConnection(currentConnection) || !Array.isArray(targets) || !targets.length ||
            targets.length > 20 || !targets.every(isReceiptReference) ||
            targets.some(target => target.documentId !== targets[0]!.documentId ||
                !receiptMatchesConnection(target, targets[0]!) || receiptMatchesConnection(target, currentConnection)) ||
            !Array.isArray(expectedGroups) || expectedGroups.length > 20) {
            throw new Error("Only one document's previous-connection links can be forgotten.");
        }
        const target = targets[0]!;
        const metadata = root.addOnData;
        const oldReceipts = metadata.getItem(RECEIPT_KEY);
        const oldGroups = metadata.getItem(GROUPS_KEY);
        const collection = parseReceipts(oldReceipts);
        if (!collection || collection.expressDocumentId !== context.expressDocumentId) {
            throw new Error("The saved links are unavailable or belong to another Express document. They were kept.");
        }
        const selected = collection.receipts.filter(receipt =>
            receipt.documentId === target.documentId && receiptMatchesConnection(receipt, target));
        if (selected.length !== targets.length || selected.some(receipt => !targets.some(item => sameReceipt(item, receipt)))) {
            throw new Error("The saved document link changed. Refresh and review it again.");
        }
        const groups = parseGroupReferences(oldGroups, context.expressDocumentId);
        parseGroupReferences(serializeGroupReferences(context.expressDocumentId, expectedGroups), context.expressDocumentId);
        const previousGroups = groups.filter(group => receiptMatchesConnection(group, target));
        if (previousGroups.length !== expectedGroups.length || previousGroups.some(group =>
            !expectedGroups.some(expected => JSON.stringify(expected) === JSON.stringify(group)))) {
            throw new Error("The previous submission links changed. Refresh and review them again.");
        }
        const remaining = collection.receipts.filter(receipt => !selected.some(item => sameReceipt(item, receipt)));
        const hasOtherPreviousLinks = remaining.some(receipt => receiptMatchesConnection(receipt, target));
        const nextGroups = groups.flatMap(group => {
            if (!receiptMatchesConnection(group, target)) return [group];
            const members = group.recovery && [...group.recovery.files, ...group.recovery.excluded];
            if (members?.some(([documentId]) => documentId === target.documentId)) {
                if (!hasOtherPreviousLinks || members.every(([documentId]) => documentId === target.documentId)) return [];
                const { recovery: ignored, ...previous } = group;
                return [{ ...previous, recoveryUnavailable: "link_forgotten" as const }];
            }
            return !group.recovery && !hasOtherPreviousLinks ? [] : [group];
        });
        const nextReceipts = remaining.length ? serializeReceipts({ ...collection, receipts: remaining }) : undefined;
        const groupsChanged = nextGroups.length !== groups.length || nextGroups.some((group, index) => group !== groups[index]);
        const nextGroupData = groupsChanged ?
            nextGroups.length ? serializeGroupReferences(context.expressDocumentId, nextGroups) : undefined : oldGroups;
        const available = metadata.remainingQuota.sizeInBytes +
            (oldGroups === undefined ? 0 : utf8Size(GROUPS_KEY) + utf8Size(oldGroups)) +
            (oldReceipts === undefined ? 0 : utf8Size(RECEIPT_KEY) + utf8Size(oldReceipts));
        const required = (nextGroupData === undefined ? 0 : utf8Size(GROUPS_KEY) + utf8Size(nextGroupData)) +
            (nextReceipts === undefined ? 0 : utf8Size(RECEIPT_KEY) + utf8Size(nextReceipts));
        if (required > available) {
            throw new Error("There is insufficient Express metadata space to forget this link safely. Existing links were kept.");
        }
        function write(key: string, value: string | undefined) {
            if (value === undefined) metadata.removeItem(key);
            else metadata.setItem(key, value);
        }
        try {
            if (groupsChanged) write(GROUPS_KEY, nextGroupData);
            write(RECEIPT_KEY, nextReceipts);
        }
        catch (error) {
            try {
                write(RECEIPT_KEY, oldReceipts);
                write(GROUPS_KEY, oldGroups);
            } catch (rollbackError) {
                throw new AggregateError([error, rollbackError],
                    "Forgetting the previous link failed and its metadata could not be fully restored. Refresh to check the saved links before retrying.");
            }
            throw error;
        }
    },
    forgetGroup(sourceDocumentId, rootId, reference) {
        const root = editor.documentRoot;
        if (root.id !== rootId) throw new Error("The Express document changed before its group link could be removed.");
        parseGroupReferences(serializeGroupReferences(sourceDocumentId, [reference]), sourceDocumentId);
        const metadata = root.addOnData;
        const previous = parseGroupReferences(metadata.getItem(GROUPS_KEY), sourceDocumentId);
        const groups = previous.filter(group => group.id !== reference.id || !receiptMatchesConnection(group, reference));
        if (groups.length === previous.length) return;
        if (groups.length) metadata.setItem(GROUPS_KEY, serializeGroupReferences(sourceDocumentId, groups));
        else metadata.removeItem(GROUPS_KEY);
    },
    readGroupReferences() {
        return { rootId: editor.documentRoot.id, raw: editor.documentRoot.addOnData.getItem(GROUPS_KEY) };
    },
    rememberGroup(sourceDocumentId, rootId, reference) {
        const root = editor.documentRoot;
        if (root.id !== rootId) throw new Error("The Express document changed before its group could be saved.");
        const metadata = root.addOnData;
        const raw = metadata.getItem(GROUPS_KEY);
        const previous = parseGroupReferences(raw, sourceDocumentId);
        const groups = [reference, ...previous.filter(group => group.id !== reference.id || !receiptMatchesConnection(group, reference))];
        let value = serializeGroupReferences(sourceDocumentId, groups);
        parseGroupReferences(value, sourceDocumentId);
        const available = metadata.remainingQuota.sizeInBytes + (raw === undefined ? -utf8Size(GROUPS_KEY) : utf8Size(raw));
        if (utf8Size(value) > available && reference.recovery) {
            const { recovery: ignored, ...withoutRecovery } = reference;
            groups[0] = { ...withoutRecovery, recoveryUnavailable: "metadata_quota" };
            value = serializeGroupReferences(sourceDocumentId, groups);
        }
        if (utf8Size(value) > available) throw new Error("There is insufficient Express metadata space for another submission group. No upload was started.");
        metadata.setItem(GROUPS_KEY, value);
    },
    reconnectGroup(context, previous, replacement, changes) {
        const root = editor.documentRoot;
        if (root.id !== context.rootId) throw new Error("The Express document changed before reconnection.");
        const metadata = root.addOnData;
        const oldGroups = metadata.getItem(GROUPS_KEY);
        const oldReceipts = metadata.getItem(RECEIPT_KEY);
        const collection = parseReceipts(oldReceipts);
        if (!collection || collection.expressDocumentId !== context.expressDocumentId) {
            throw new Error("The saved associations belong to another Express document.");
        }
        const groups = parseGroupReferences(oldGroups, context.expressDocumentId);
        const original = groups.find(group => group.id === previous.id && receiptMatchesConnection(group, previous));
        const applied = groups.some(group => JSON.stringify(group) === JSON.stringify(replacement));
        if ((!original && !applied) || (original && JSON.stringify(original) !== JSON.stringify(previous)) ||
            !previous.recovery || !replacement.recovery || !replacement.tenantConnection ||
            receiptMatchesConnection(previous, replacement) || previous.workfrontHost !== replacement.workfrontHost) {
            throw new Error("The saved bundle changed. Review the whole bundle again.");
        }
        const members = [...previous.recovery.files, ...previous.recovery.excluded];
        const replacements = [...replacement.recovery.files, ...replacement.recovery.excluded];
        if (members.length !== changes.length || new Set(members.map(file => file[0])).size !== members.length ||
            replacements.length !== members.length || new Set(replacements.map(file => file[0])).size !== replacements.length ||
            replacements.some(([documentId, documentVersionId, submissionId]) => !changes.some(change =>
                change.replacement.documentId === documentId && change.replacement.documentVersionId === documentVersionId &&
                change.replacement.submissionId === submissionId)) ||
            members.some(([documentId, documentVersionId, submissionId]) => !changes.some(change =>
                change.previous.some(receipt => receipt.documentId === documentId && receipt.documentVersionId === documentVersionId &&
                    receipt.submissionId === submissionId && receiptMatchesConnection(receipt, previous)))) ||
            changes.some(change => !receiptMatchesConnection(change.replacement, replacement))) {
            throw new Error("Every original bundle member must be reconnected together.");
        }
        const nextReceipts = serializeReceipts(reconnectReceipts(collection, changes));
        const nextGroups = serializeGroupReferences(context.expressDocumentId, [
            replacement, ...groups.filter(group => !(group.id === previous.id && receiptMatchesConnection(group, previous)) &&
                !(group.id === replacement.id && receiptMatchesConnection(group, replacement)))
        ]);
        parseGroupReferences(nextGroups, context.expressDocumentId);
        const available = metadata.remainingQuota.sizeInBytes +
            (oldGroups === undefined ? -utf8Size(GROUPS_KEY) : utf8Size(oldGroups)) +
            (oldReceipts === undefined ? -utf8Size(RECEIPT_KEY) : utf8Size(oldReceipts));
        if (utf8Size(nextReceipts) + utf8Size(nextGroups) > available) {
            throw new Error("There is insufficient Express metadata space to reconnect this bundle. Existing associations were kept.");
        }
        metadata.setItem(GROUPS_KEY, nextGroups);
        try {
            metadata.setItem(RECEIPT_KEY, nextReceipts);
        } catch (error) {
            if (oldGroups === undefined) metadata.removeItem(GROUPS_KEY);
            else metadata.setItem(GROUPS_KEY, oldGroups);
            throw error;
        }
    },
    readReceipts() {
        return { rootId: editor.documentRoot.id, raw: editor.documentRoot.addOnData.getItem(RECEIPT_KEY) };
    },
    recordReceipt(context, receipt) {
        const root = editor.documentRoot;
        if (root.id !== context.rootId) throw new Error("The Express document changed before its receipt could be saved.");
        const metadata = root.addOnData;
        const raw = metadata.getItem(RECEIPT_KEY);
        const bytes = metadata.remainingQuota.sizeInBytes + (raw === undefined ? -utf8Size(RECEIPT_KEY) : utf8Size(raw));
        const collection = mergeReceipt(raw, context.expressDocumentId, receipt, bytes);
        metadata.setItem(RECEIPT_KEY, serializeReceipts(collection));
        return collection;
    },
    removeReceipts(context, receipts) {
        const root = editor.documentRoot;
        if (root.id !== context.rootId) throw new Error("The Express document changed before its saved links could be removed.");
        if (!Array.isArray(receipts) || receipts.length > 20 || !receipts.every(isReceiptReference)) {
            throw new Error("The saved links to remove are invalid.");
        }
        const metadata = root.addOnData;
        const collection = parseReceipts(metadata.getItem(RECEIPT_KEY));
        if (!collection) return undefined;
        if (collection.expressDocumentId !== context.expressDocumentId) {
            throw new Error("Saved links belong to a different Express document. They were not changed.");
        }
        const remaining = collection.receipts.filter(receipt => !receipts.some(target => sameReceipt(receipt, target)));
        if (remaining.length === collection.receipts.length) return collection;
        if (!remaining.length) {
            metadata.removeItem(RECEIPT_KEY);
            return undefined;
        }
        const next = { ...collection, receipts: remaining };
        metadata.setItem(RECEIPT_KEY, serializeReceipts(next));
        return next;
    }
};

addOnSandboxSdk.instance.runtime.exposeApi(api);
