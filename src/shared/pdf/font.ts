import { readFileSync } from "node:fs";
import { ServiceUnavailableError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";

/**
 * The repository-managed Bengali font (Noto Sans Bengali 3.011, SIL OFL 1.1 — see `fonts/OFL.txt`).
 *
 * Every rendered document gets the font as base64 data-URL `@font-face` rules (regular + bold), so Chromium
 * never depends on a Bengali font installed on the host. Reading the files is cached once per process; if the
 * bundle is missing the render fails with a clear 503 instead of silently printing missing-glyph boxes.
 */
export const PDF_FONT_FAMILY = "ScopeWise Bengali";
export const PDF_FONT_FILES = {
    regular: "NotoSansBengali-Regular.ttf",
    bold: "NotoSansBengali-Bold.ttf",
} as const;

/** Bengali Unicode block (U+0980–U+09FF), including digits and signs. */
const bengali_text = /[\u0980-\u09FF]/;

let cachedFontFaceCss: string | undefined;

const fontFace = (file: string, weight: number): string => {
    const bytes = readFileSync(new URL(`./fonts/${file}`, import.meta.url));
    if (bytes.byteLength === 0) throw new Error(`${file} is empty`);
    const base64 = bytes.toString("base64");
    return `@font-face { font-family: "${PDF_FONT_FAMILY}"; src: url("data:font/ttf;base64,${base64}") format("truetype"); font-weight: ${weight}; font-style: normal; font-display: block; }`;
};

export const loadPdfFontFaceCss = (): string => {
    if (cachedFontFaceCss !== undefined) return cachedFontFaceCss;
    try {
        cachedFontFaceCss = `${fontFace(PDF_FONT_FILES.regular, 400)}\n${fontFace(PDF_FONT_FILES.bold, 700)}`;
        return cachedFontFaceCss;
    } catch (error) {
        logger.error({ err: error }, "bundled PDF font could not be loaded");
        throw new ServiceUnavailableError(
            "PDF rendering is not configured on this server: the bundled Bengali font is unavailable.",
        );
    }
};

/** Injects the bundled `@font-face` rules into a document head (or in front of the HTML if it has no head). */
export const embedPdfFontFace = (html: string): string => {
    const style = `<style data-scopewise-font="bengali">${loadPdfFontFaceCss()}</style>`;
    if (/<head[^>]*>/i.test(html)) {
        return html.replace(/<head[^>]*>/i, (tag) => `${tag}\n${style}`);
    }
    return `${style}\n${html}`;
};

/** Whether a document contains Bengali text that needs the bundled font to be shaped and drawn. */
export const hasBengaliText = (html: string): boolean => bengali_text.test(html);

/** For tests: drop the cached font CSS so a changed/missing asset is re-read. */
export const resetPdfFontCacheForTests = (): void => {
    cachedFontFaceCss = undefined;
};
