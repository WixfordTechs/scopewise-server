import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import {
    embedPdfFontFace,
    hasBengaliText,
    loadPdfFontFaceCss,
    PDF_FONT_FAMILY,
    PDF_FONT_FILES,
} from "@shared/pdf/font.js";
import { scopePackHtml } from "@modules/documents/documents.html.js";
import type { ScopePackDoc } from "@modules/scope/models/scope-pack.model.js";
import { Types } from "mongoose";

describe("bundled Bengali PDF font", () => {
    it("loads the repository-managed Noto Sans Bengali font as a data-URL @font-face", () => {
        const css = loadPdfFontFaceCss();
        expect(css).toContain("@font-face");
        expect(css).toContain(`font-family: "${PDF_FONT_FAMILY}"`);
        expect(css).toContain("data:font/ttf;base64,");
        expect(css).toContain('format("truetype")');
        // The font files and their SIL OFL license ship in the repository.
        expect(PDF_FONT_FILES.regular).toBe("NotoSansBengali-Regular.ttf");
        expect(PDF_FONT_FILES.bold).toBe("NotoSansBengali-Bold.ttf");
        for (const file of [PDF_FONT_FILES.regular, PDF_FONT_FILES.bold]) {
            const font = readFileSync(
                new URL(`../../src/shared/pdf/fonts/${file}`, import.meta.url),
            );
            expect(font.byteLength).toBeGreaterThan(100_000);
        }
        expect(css).toContain("font-weight: 400");
        expect(css).toContain("font-weight: 700");
        const license = readFileSync(
            new URL("../../src/shared/pdf/fonts/OFL.txt", import.meta.url),
            "utf8",
        );
        expect(license).toContain("SIL OPEN FONT LICENSE Version 1.1");
    });

    it("injects the font face into a document head and detects Bengali text", () => {
        const html = embedPdfFontFace(
            '<!doctype html><html lang="bn"><head><meta charset="utf-8"></head><body>বাংলা</body></html>',
        );
        expect(html).toMatch(/<head>\n<style data-scopewise-font="bengali">/);
        expect(hasBengaliText("<p>বাংলা নির্দেশিকা</p>")).toBe(true);
        expect(hasBengaliText("<p>English only</p>")).toBe(false);
    });

    it("the document templates name the bundled font family", () => {
        const html = scopePackHtml({
            pack: {
                _id: new Types.ObjectId(),
                briefId: new Types.ObjectId(),
                number: 1,
                status: "locked",
                answers: {},
                items: [],
                features: [],
                openQuestions: [],
                checksum: "a".repeat(64),
                lockedAt: new Date("2026-12-16T10:00:00.000Z"),
                supersededAt: null,
                createdAt: new Date("2026-12-16T10:00:00.000Z"),
            } as ScopePackDoc,
            project: "Clinic booking",
            briefLanguage: "bn",
        });
        expect(html).toContain('"ScopeWise Bengali"');
        expect(html).toContain("বাংলা নির্দেশিকা");
    });
});
