import type { AddOnSDKAPI } from "@adobe/ccweb-add-on-sdk-types/iframe-ui";
import { describe, expect, it, vi } from "vitest";
import { availableFormats, ExpressService, type ExportFormat, type ExportScope } from "../src/services/express";

function documentService(hasMotion: boolean) {
    const staticPage = {
        hasTemporalContent: false, hasVideoContent: false, hasAudioContent: false, hasAnimatedContent: false
    };
    const getPagesMetadata = vi.fn(async ({ range }: { range: string }) =>
        range === "entireDocument" ? [staticPage, { ...staticPage, hasVideoContent: hasMotion }] : [staticPage]);
    const createRenditions = vi.fn().mockResolvedValue([{ blob: new Blob(["content"]) }]);
    const sdk = {
        app: { document: {
            getPagesMetadata, isPresentation: vi.fn().mockResolvedValue(false),
            title: vi.fn().mockResolvedValue("Campaign"),
            exportAllowed: vi.fn().mockResolvedValue(true), createRenditions
        } },
        constants: {
            Range: { currentPage: "currentPage", entireDocument: "entireDocument" },
            RenditionFormat: { png: "png", jpg: "jpg", pdf: "pdf", mp4: "mp4", pptx: "pptx" },
            RenditionIntent: { export: "export" }
        }
    } as AddOnSDKAPI;
    return { service: new ExpressService(sdk), getPagesMetadata, createRenditions };
}

describe("export formats", () => {
    it("rejects a service-unsupported format before invoking Express export", async () => {
        const { service, createRenditions } = documentService(false);
        await expect(service.exportFiles("pdf", "entireDocument", undefined, {
            maxBytes: 10, contentTypes: ["image/png"]
        })).rejects.toThrow("not supported by the upload service");
        expect(createRenditions).not.toHaveBeenCalled();
    });

    it("accepts the exact service byte limit and rejects an oversized or incompatible rendition before returning uploadable files", async () => {
        const { service, createRenditions } = documentService(false);
        const limits = { maxBytes: 5, contentTypes: ["image/png"] };
        createRenditions.mockResolvedValueOnce([{ blob: new Blob(["12345"], { type: "image/png" }) }]);
        expect(await service.exportFiles("png", "entireDocument", undefined, limits)).toHaveLength(1);
        for (const blob of [
            new Blob(["123456"], { type: "image/png" }), new Blob(["1"], { type: "text/plain" })
        ]) {
            createRenditions.mockResolvedValueOnce([{ blob: new Blob(["ok"], { type: "image/png" }) }, { blob }]);
            await expect(service.exportFiles("png", "entireDocument", undefined, limits)).rejects.toThrow("No file was uploaded");
        }
    });

    it("restricts temporal content to MP4 and keeps static formats unchanged", () => {
        expect(availableFormats(false, false, "currentPage")).toEqual(["png", "jpg", "pdf"]);
        expect(availableFormats(true, false, "currentPage")).toEqual(["mp4"]);
        expect(availableFormats(true, true, "entireDocument")).toEqual(["mp4"]);
        expect(availableFormats(false, true, "currentPage")).not.toContain("pptx");
        expect(availableFormats(false, true, "entireDocument")).toContain("pptx");
    });

    it("detects video on another page and describes the entire document even when the current page is static", async () => {
        const { service, getPagesMetadata } = documentService(true);
        expect(await service.describe("currentPage")).toMatchObject({
            hasMotion: true, scope: "entireDocument", pageCount: 2, formats: ["mp4"]
        });
        expect(getPagesMetadata).toHaveBeenCalledExactlyOnceWith({ range: "entireDocument" });
    });

    it.each<[ExportFormat, ExportScope]>([
        ["png", "entireDocument"], ["jpg", "currentPage"], ["mp4", "currentPage"]
    ])("rejects video export as %s / %s before creating any rendition", async (format, scope) => {
        const { service, createRenditions } = documentService(true);
        await expect(service.exportFiles(format, scope)).rejects.toThrow("entire document in MP4");
        expect(createRenditions).not.toHaveBeenCalled();
    });

    it("exports video as one entire-document MP4 using export intent", async () => {
        const { service, createRenditions } = documentService(true);
        const files = await service.exportFiles("mp4", "entireDocument");
        expect(createRenditions).toHaveBeenCalledExactlyOnceWith({
            range: "entireDocument", format: "mp4"
        }, "export");
        expect(files).toHaveLength(1);
        expect(files[0]?.name).toBe("Campaign.mp4");
    });

    it("preserves current-page image export for static documents", async () => {
        const { service, createRenditions } = documentService(false);
        expect(await service.describe("currentPage")).toMatchObject({
            hasMotion: false, scope: "currentPage", pageCount: 1, formats: ["png", "jpg", "pdf"]
        });
        const files = await service.exportFiles("png", "currentPage");
        expect(files[0]?.name).toBe("Campaign.png");
        expect(createRenditions).toHaveBeenCalledExactlyOnceWith({ range: "currentPage", format: "png" }, "export");
    });

    it("keeps page numbers to distinguish multiple exported files without adding submission IDs", async () => {
        const { service, createRenditions } = documentService(false);
        createRenditions.mockResolvedValue([
            { blob: new Blob(["first page"]) }, { blob: new Blob(["second page"]) }
        ]);
        const files = await service.exportFiles("png", "entireDocument");
        expect(files.map(file => file.name)).toEqual(["Campaign-1.png", "Campaign-2.png"]);
    });
});
