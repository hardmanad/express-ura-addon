import addOnSandboxSdk from "add-on-sdk-document-sandbox";
import { editor } from "express-document-sdk";
import { mergeReceipt, parseReceipts, RECEIPT_KEY, sameReceipt, utf8Size, type ReceiptApi } from "./contracts/receipts";
import { GROUPS_KEY, parseGroupReferences, type GroupReferenceApi } from "./contracts/versioning";

const api: ReceiptApi & GroupReferenceApi = {
    forgetGroup(sourceDocumentId, rootId, reference) {
        const root = editor.documentRoot;
        if (root.id !== rootId) throw new Error("The Express document changed before its group link could be removed.");
        parseGroupReferences(JSON.stringify({ sourceDocumentId, groups: [reference] }), sourceDocumentId);
        const metadata = root.addOnData;
        const previous = parseGroupReferences(metadata.getItem(GROUPS_KEY), sourceDocumentId);
        const groups = previous.filter(group => group.id !== reference.id || group.workfrontHost !== reference.workfrontHost);
        if (groups.length === previous.length) return;
        if (groups.length) metadata.setItem(GROUPS_KEY, JSON.stringify({ sourceDocumentId, groups }));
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
        const groups = [reference, ...previous.filter(group => group.id !== reference.id)];
        const value = JSON.stringify({ sourceDocumentId, groups });
        parseGroupReferences(value, sourceDocumentId);
        const available = metadata.remainingQuota.sizeInBytes + (raw === undefined ? -utf8Size(GROUPS_KEY) : utf8Size(raw));
        if (utf8Size(value) > available) throw new Error("There is insufficient Express metadata space for another submission group. No upload was started.");
        metadata.setItem(GROUPS_KEY, value);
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
        metadata.setItem(RECEIPT_KEY, JSON.stringify(collection));
        return collection;
    },
    removeReceipts(context, receipts) {
        const root = editor.documentRoot;
        if (root.id !== context.rootId) throw new Error("The Express document changed before its saved links could be removed.");
        if (!Array.isArray(receipts) || receipts.length > 20 || receipts.some(receipt =>
            !receipt || [receipt.submissionId, receipt.documentId, receipt.documentVersionId, receipt.workfrontHost]
                .some(value => typeof value !== "string" || !value))) {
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
        metadata.setItem(RECEIPT_KEY, JSON.stringify(next));
        return next;
    }
};

addOnSandboxSdk.instance.runtime.exposeApi(api);
