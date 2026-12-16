import React from "react";
import { ProgressCircle } from "@swc-react/progress-circle";

export default function LoadingIndicator({ label }: { label: string }) {
    return <p className="submission-progress hint" role="status">
        <ProgressCircle size="s" indeterminate label={label} />
        <span>{label}</span>
    </p>;
}
