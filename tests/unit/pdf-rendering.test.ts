import { afterEach, describe, expect, it, vi } from "vitest";

/** D9: with no browser on the deployment, PDF rendering says so (503) instead of answering an empty file. */
describe("PDF rendering", () => {
    const original = process.env.CHROMIUM_EXECUTABLE_PATH;
    afterEach(() => {
        if (original === undefined) delete process.env.CHROMIUM_EXECUTABLE_PATH;
        else process.env.CHROMIUM_EXECUTABLE_PATH = original;
        vi.resetModules();
    });

    it("refuses clearly when no Chromium is configured", async () => {
        delete process.env.CHROMIUM_EXECUTABLE_PATH;
        vi.resetModules();
        const { renderPdf, pdfRenderingAvailable } = await import("@shared/pdf/chromium.js");
        expect(pdfRenderingAvailable()).toBe(false);
        await expect(renderPdf("<html></html>")).rejects.toMatchObject({
            httpStatus: 503,
        });
    });
});
