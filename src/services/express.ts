import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";

export type ExportFormat = "png" | "jpg" | "pdf" | "mp4" | "pptx";
export type ExportScope = "currentPage" | "entireDocument";
export interface ExportFile {
    name: string;
    blob: Blob;
    pageId?: string;
}

export function availableFormats(hasMotion: boolean, isPresentation: boolean, scope: ExportScope): ExportFormat[] {
    if (hasMotion) return ["mp4"];
    const formats: ExportFormat[] = ["png", "jpg", "pdf"];
    if (isPresentation && scope === "entireDocument") formats.push("pptx");
    return formats;
}

export class ExpressService {
    constructor(private readonly sdk: AddOnSDKAPI) {}

    async describe(scope: ExportScope) {
        const [documentPages, isPresentation, title] = await Promise.all([
            this.sdk.app.document.getPagesMetadata({ range: this.sdk.constants.Range.entireDocument }),
            this.sdk.app.document.isPresentation(),
            this.sdk.app.document.title()
        ]);
        if (!documentPages.length) throw new Error("No Express pages are available to export.");
        const hasMotion = documentPages.some(page =>
            page.hasTemporalContent || page.hasVideoContent || page.hasAudioContent || page.hasAnimatedContent
        );
        const exportScope = hasMotion ? "entireDocument" : scope;
        const pages = exportScope === "entireDocument" ? documentPages :
            await this.sdk.app.document.getPagesMetadata({ range: this.sdk.constants.Range[exportScope] });
        if (!pages.length) throw new Error("No Express pages are available to export.");
        return {
            title, pageCount: pages.length, pages, documentPageCount: documentPages.length, hasMotion, scope: exportScope,
            formats: availableFormats(hasMotion, isPresentation, exportScope)
        };
    }

    async exportFiles(format: ExportFormat, scope: ExportScope, pageIds?: string[]): Promise<ExportFile[]> {
        const description = await this.describe(scope);
        if (description.hasMotion && (scope !== "entireDocument" || format !== "mp4")) {
            throw new Error("Video documents must be exported as the entire document in MP4 format. Refresh the export settings.");
        }
        if (!description.formats.includes(format)) {
            throw new Error("The document changed. Refresh the available export formats.");
        }
        if (!await this.sdk.app.document.exportAllowed()) {
            throw new Error("Adobe Express currently restricts export of this document. Obtain approval before exporting.");
        }
        const renditions = await this.sdk.app.document.createRenditions({
            range: this.sdk.constants.Range[pageIds ? "specificPages" : scope],
            ...(pageIds ? { pageIds } : {}),
            format: this.sdk.constants.RenditionFormat[format]
        }, this.sdk.constants.RenditionIntent.export);
        if (!renditions.length || renditions.some(rendition => rendition.blob.size === 0)) {
            throw new Error("Express returned no usable exported content.");
        }
        const title = description.title.replace(/[\\/:*?"|<>\u0000-\u001f]/g, "-")
            .replace(/[. ]+$/g, "").slice(0, 150) || "Express document";
        return renditions.map((rendition, index) => ({
            name: `${title}${renditions.length > 1 ? `-${index + 1}` : ""}.${format}`,
            blob: rendition.blob,
            ...((format === "png" || format === "jpg") && "metadata" in rendition &&
                rendition.metadata !== null && typeof rendition.metadata === "object" &&
                "id" in rendition.metadata && typeof rendition.metadata.id === "string"
                ? { pageId: rendition.metadata.id } : {})
        }));
    }
}
