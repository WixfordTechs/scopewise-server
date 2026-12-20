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

const flush = () => new Promise<void>((resolve) => setTimeout(resolve, 0));

/**
 * Resource bound: each render launches a Chromium process, so concurrent renders are capped and the waiting
 * queue is bounded. These tests drive a fake puppeteer; they assert admission behaviour, not rendering quality.
 */
describe("PDF rendering concurrency gate", () => {
    let releaseAll: Array<() => void> = [];

    afterEach(() => {
        while (releaseAll.length > 0) releaseAll.shift()!();
        releaseAll = [];
        vi.doUnmock("puppeteer-core");
        vi.unstubAllEnvs();
        vi.resetModules();
    });

    const loadWithMockedBrowser = async (concurrency: number) => {
        const launch = vi.fn(async () => {
            await new Promise<void>((resolve) => {
                releaseAll.push(resolve);
            });
            return {
                newPage: vi.fn(async () => ({
                    setContent: vi.fn(async () => undefined),
                    pdf: vi.fn(async () => Buffer.from("%PDF-1.4")),
                })),
                close: vi.fn(async () => undefined),
                process: vi.fn(() => null),
            };
        });
        vi.doMock("puppeteer-core", () => ({ default: { launch } }));
        vi.stubEnv("CHROMIUM_EXECUTABLE_PATH", "/usr/bin/chromium");
        vi.stubEnv("PDF_RENDER_CONCURRENCY", String(concurrency));
        vi.resetModules();
        const [{ renderPdf }, { MetricsRegistry }] = await Promise.all([
            import("@shared/pdf/chromium.js"),
            import("@middleware/metrics.middleware.js"),
        ]);
        const metric = async (name: string): Promise<number> => {
            const matcher = new RegExp(`^${name}(?:\\{[^}]*\\})?\\s+([-+eE0-9.]+)$`);
            for (const line of (await MetricsRegistry.get().render()).split("\n")) {
                const match = matcher.exec(line.trim());
                if (match) return Number(match[1]);
            }
            return 0;
        };
        return { renderPdf, launch, metric };
    };

    it("runs no more than the configured number of browsers and queues the next render", async () => {
        const { renderPdf, launch, metric } = await loadWithMockedBrowser(2);
        const one = renderPdf("<html>1</html>");
        const two = renderPdf("<html>2</html>");
        const three = renderPdf("<html>3</html>");
        await flush();
        expect(launch).toHaveBeenCalledTimes(2);
        expect(await metric("pdf_active_renders")).toBe(2);
        expect(await metric("pdf_render_queue_depth")).toBe(1);

        // Releasing one running render lets the queued render take the freed slot.
        releaseAll.shift()!();
        await flush();
        expect(launch).toHaveBeenCalledTimes(3);
        expect(await metric("pdf_active_renders")).toBe(2);
        expect(await metric("pdf_render_queue_depth")).toBe(0);

        while (releaseAll.length > 0) releaseAll.shift()!();
        await expect(Promise.all([one, two, three])).resolves.toHaveLength(3);
        expect(await metric("pdf_active_renders")).toBe(0);
        expect(await metric("pdf_render_queue_depth")).toBe(0);
    });

    it("rejects with 503 when the waiting queue is full instead of spawning without bound", async () => {
        const { renderPdf, launch, metric } = await loadWithMockedBrowser(1);
        const queued = [
            renderPdf("<html>1</html>"),
            renderPdf("<html>2</html>"),
            renderPdf("<html>3</html>"),
            renderPdf("<html>4</html>"),
            renderPdf("<html>5</html>"),
        ];
        await flush();
        expect(launch).toHaveBeenCalledTimes(1);
        expect(await metric("pdf_active_renders")).toBe(1);
        expect(await metric("pdf_render_queue_depth")).toBe(4);
        const rejectionsBefore = await metric("pdf_render_queue_rejections_total");

        await expect(renderPdf("<html>overflow</html>")).rejects.toMatchObject({
            httpStatus: 503,
        });
        expect(await metric("pdf_render_queue_rejections_total")).toBe(rejectionsBefore + 1);
        expect(await metric("pdf_render_queue_depth")).toBe(4);

        // Drain the accepted work: releasing each browser lets the next queued render start.
        for (let i = 0; i < queued.length; i += 1) {
            for (let spin = 0; spin < 20 && releaseAll.length === 0; spin += 1) await flush();
            releaseAll.shift()!();
        }
        await expect(Promise.all(queued)).resolves.toHaveLength(5);
        expect(await metric("pdf_active_renders")).toBe(0);
        expect(await metric("pdf_render_queue_depth")).toBe(0);
    });
});
