import { env } from "@config/env.js";
import { ServiceUnavailableError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import puppeteer from "puppeteer-core";

/** How long one document render may take. A quiet page renders in well under a second. */
const render_timeout_ms = 30_000;

/**
 * Renders HTML to a PDF with a Chromium the deployment provides (D9, owner's answer 2026-12-17: `puppeteer-core` and
 * an ops-installed browser, so the npm package stays small and the image carries the browser only where it is
 * wanted). The browser is launched per render and closed in `finally`: a render is rare, and a leaked browser
 * process in a container is worse than a few hundred milliseconds.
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
    const browser = await puppeteer.launch({
        executablePath,
        headless: true,
        // A container has no user namespaces for the sandbox and a small /dev/shm; both flags are the usual pair.
        args: ["--no-sandbox", "--disable-dev-shm-usage", "--font-render-hinting=none"],
        timeout: options.timeoutMs ?? render_timeout_ms,
    });
    try {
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
        await browser.close().catch((closeError: unknown) => {
            logger.error({ err: closeError }, "could not close the document browser");
        });
    }
};

/** Whether this deployment can render documents at all, so a screen can hide what would only answer 503. */
export const pdfRenderingAvailable = (): boolean => Boolean(env.CHROMIUM_EXECUTABLE_PATH);
