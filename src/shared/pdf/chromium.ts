import { env } from "@config/env.js";
import { MetricsRegistry } from "@middleware/metrics.middleware.js";
import { ServiceUnavailableError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import puppeteer from "puppeteer-core";

/** How long one document render may take. A quiet page renders in well under a second. */
const render_timeout_ms = 30_000;
/** How long a browser gets to close before its process is killed. */
const browser_close_timeout_ms = 5_000;
/** How many renders may wait for a slot per allowed concurrent render. */
const queue_multiplier = 4;

type Browser = Awaited<ReturnType<typeof puppeteer.launch>>;
type Waiter = (release: () => void) => void;

let rendersInFlight = 0;
const waitingRenders: Waiter[] = [];

const metrics = (): MetricsRegistry => MetricsRegistry.get();

const makeRelease = (): (() => void) => {
    let released = false;
    return () => {
        if (released) return;
        released = true;
        const next = waitingRenders.shift();
        metrics().pdfRenderQueueDepth.set(waitingRenders.length);
        if (next) {
            next(makeRelease());
        } else {
            rendersInFlight -= 1;
            metrics().pdfActiveRenders.set(rendersInFlight);
        }
    };
};

/**
 * Bounded admission for browser launches.
 *
 * Chromium is the largest allocation this process can make: a browser is launched per render and costs a few
 * hundred MB of RSS. Without this gate a burst of document requests (allowed at the global rate limit) would
 * spawn as many browsers as the host has memory for. The queue is bounded too, so overload fails fast with 503
 * instead of retaining request bodies indefinitely.
 */
const acquireRenderSlot = async (): Promise<() => void> => {
    const maxConcurrent = env.PDF_RENDER_CONCURRENCY;
    if (rendersInFlight < maxConcurrent) {
        rendersInFlight += 1;
        metrics().pdfActiveRenders.set(rendersInFlight);
        metrics().pdfRenderQueueDepth.set(waitingRenders.length);
        return makeRelease();
    }
    if (waitingRenders.length >= maxConcurrent * queue_multiplier) {
        metrics().pdfRenderQueueRejectionsTotal.inc();
        throw new ServiceUnavailableError("Document rendering is busy. Try again shortly.");
    }
    return new Promise<() => void>((resolve) => {
        waitingRenders.push(resolve);
        metrics().pdfRenderQueueDepth.set(waitingRenders.length);
    });
};

const closeBrowser = async (browser: Browser): Promise<void> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), browser_close_timeout_ms);
        timer.unref?.();
    });
    const closed = browser.close().then(
        () => "closed" as const,
        (closeError: unknown) => {
            logger.error({ err: closeError }, "could not close the document browser");
            return "failed" as const;
        },
    );
    try {
        const outcome = await Promise.race([closed, timeout]);
        if (outcome === "timeout") {
            browser.process()?.kill("SIGKILL");
            logger.error(
                { timeoutMs: browser_close_timeout_ms },
                "document browser did not close in time and was killed",
            );
        }
    } finally {
        if (timer) clearTimeout(timer);
    }
};

/**
 * Renders HTML to a PDF with a Chromium the deployment provides (D9, owner's answer 2026-12-17: `puppeteer-core` and
 * an ops-installed browser, so the npm package stays small and the image carries the browser only where it is
 * wanted). The browser is launched per render and closed in `finally`: a render is rare, and a leaked browser
 * process in a container is worse than a few hundred milliseconds.
 *
 * Concurrent renders are bounded by `PDF_RENDER_CONCURRENCY` and a small waiting queue; when both are full the
 * request answers 503 rather than spawning an unbounded number of browser processes.
 *
 * `CHROMIUM_EXECUTABLE_PATH` unset means PDF rendering is off, and the answer is a plain 503 rather than an empty
 * file. Bangla output needs a Bangla font installed next to the browser; the documents name a font stack, and the
 * environment notes carry the requirement (`docs/environment-and-secrets.md`).
 */
export const renderPdf = async (
    html: string,
    options: { readonly timeoutMs?: number } = {},
): Promise<Buffer> => {
    const executablePath = env.CHROMIUM_EXECUTABLE_PATH;
    if (!executablePath) {
        throw new ServiceUnavailableError(
            "PDF rendering is not configured on this server: set CHROMIUM_EXECUTABLE_PATH.",
        );
    }
    const release = await acquireRenderSlot();
    let browser: Browser | undefined;
    try {
        browser = await puppeteer.launch({
            executablePath,
            headless: true,
            // A container has no user namespaces for the sandbox and a small /dev/shm; both flags are the usual pair.
            args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none"],
            timeout: options.timeoutMs ?? render_timeout_ms,
        });
        const page = await browser.newPage();
        // `load` waits for the stylesheet and fonts in the document; there are no other requests to wait for.
        // Bengali is written with conjuncts, so the page declares the language for the shaper.
        await page.setContent(html, { waitUntil: "load", timeout: render_timeout_ms });
        const pdf = await page.pdf({
            format: "A4",
            printBackground: true,
            margin: { top: "18mm", right: "16mm", bottom: "18mm", left: "16mm" },
        });
        return Buffer.from(pdf);
    } catch (error) {
        logger.error({ err: error }, "document render failed");
        throw new ServiceUnavailableError(
            "The document could not be rendered. Try again, or ask support.",
        );
    } finally {
        if (browser) await closeBrowser(browser);
        release();
    }
};

/** Whether this deployment can render documents at all, so a screen can hide what would only answer 503. */
export const pdfRenderingAvailable = (): boolean => Boolean(env.CHROMIUM_EXECUTABLE_PATH);
