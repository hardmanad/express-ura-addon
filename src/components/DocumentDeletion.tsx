import React from "react";
import { Button } from "@swc-react/button";
import { errorMessage } from "../services/http";
import type { DocumentDeletion } from "../workflows/document-links";
import { documentAccessMessage, isDocumentAccessError } from "../workflows/submission-history";

export interface DocumentLookupStatus { text: string; error?: boolean }

export function submissionLookupError(error: unknown): DocumentLookupStatus {
    if (isDocumentAccessError(error)) return { text: documentAccessMessage };
    return { text: errorMessage(error), error: true };
}

export function DocumentLookupMessage({ status }: { status: DocumentLookupStatus }) {
    return <p role={status.error ? "alert" : "status"} className={status.error ? "error" : "hint"}>{status.text}</p>;
}

export function DocumentDeletionConsent({ deletion, confirming, busy, onReview, onCancel, onConfirm }: {
    deletion?: DocumentDeletion; confirming: boolean; busy: boolean;
    onReview: () => void; onCancel: () => void; onConfirm: () => void;
}) {
    if (deletion?.reason !== "document") return null;
    return <div className="remove-receipt">
        <p role="status">Workfront reported that this document was deleted.</p>
        {confirming ? <>
            <p className="hint">If it has not been restored, agree to delete its saved metadata from this Express file
                for everyone. This does not change any Workfront content.</p>
            <div className="receipt-actions">
                <Button size="s" variant="secondary" disabled={busy} onClick={onConfirm}>Agree and delete metadata</Button>
                <Button size="s" variant="secondary" disabled={busy} onClick={onCancel}>Keep metadata</Button>
            </div>
        </> : <Button size="s" variant="secondary" disabled={busy} onClick={onReview}>Review deleted document</Button>}
    </div>;
}
