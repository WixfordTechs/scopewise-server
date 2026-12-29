import { execFileSync, spawnSync } from "node:child_process";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { Types } from "mongoose";
import { afterAll, describe, expect, it } from "vitest";
import { renderPdf } from "@shared/pdf/chromium.js";
import { estimateHtml, scopePackHtml, srsHtml } from "@modules/documents/documents.html.js";
import { invoiceHtml } from "@modules/documents/invoice.html.js";
import type { ScopePackDoc } from "@modules/scope/models/scope-pack.model.js";
import type { EstimateSnapshotDoc } from "@modules/estimate/models/estimate-snapshot.model.js";

const chromium = process.env.CHROMIUM_EXECUTABLE_PATH;
const hasChromium = Boolean(chromium && existsSync(chromium));
const hasPdfTools = (binary: string): boolean =>
    spawnSync("which", [binary], { encoding: "utf8" }).status === 0;

/**
 * Real Chromium Bengali rendering through the production renderer. Runs when `CHROMIUM_EXECUTABLE_PATH` points
 * at a browser (always in local verification / `pnpm pdf:bangla`); skipped where no browser is configured.
 */
describe.skipIf(!hasChromium)("Bengali PDF rendering (real Chromium)", () => {
    const outputDir = mkdtempSync(path.join(os.tmpdir(), "scopewise-bn-pdf-"));
    afterAll(() => rmSync(outputDir, { recursive: true, force: true }));

    const pack: ScopePackDoc = {
        _id: new Types.ObjectId(),
        briefId: new Types.ObjectId(),
        number: 2,
        status: "locked",
        answers: {},
        items: Array.from({ length: 20 }, (_, index) => ({
            itemId: `i${index}`,
            featureKey: `f${index}`,
            name: `বৈশিষ্ট্য ${index + 1} · Booking flow`,
            status: index % 2 === 0 ? "confirmed" : "assumed",
            questionId: `q${index}`,
            note: index % 3 === 0 ? "বাংলা নোট: রোগীর তথ্য ও রিমাইন্ডার (SMS)।" : null,
            mvp: index < 4,
        })),
        features: [],
        openQuestions: [
            { questionId: "q1", text: "প্রথম রিমাইন্ডারের পরে কে সময় পরিবর্তন করবে?" },
            { questionId: "q2", text: "Refund policy — আংশিক না সম্পূর্ণ?" },
        ],
        checksum: "a".repeat(64),
        lockedAt: new Date("2026-12-16T10:00:00.000Z"),
        supersededAt: null,
        createdAt: new Date("2026-12-16T10:00:00.000Z"),
    } as ScopePackDoc;

    const templates: Array<{ kind: string; html: string; needle: string }> = [
        {
            kind: "scope-pack",
            html: scopePackHtml({
                pack,
                project: "ক্লিনিক বুকিং প্ল্যাটফর্ম (Clinic)",
                briefLanguage: "bn",
            }),
            needle: "বাংলা নির্দেশিকা",
        },
        {
            kind: "srs",
            html: srsHtml({
                project: "ক্লিনিক বুকিং",
                client: "রহিম ট্রেডার্স",
                agency: "স্টুডিও ওয়ান",
                scope: ["রোগীর বুকিং ও SMS রিমাইন্ডার", "Admin console ড্যাশবোর্ড"],
                milestones: [
                    {
                        number: 1,
                        scope: "বুকিং ফ্লো (Booking flow) — রোগীর নাম ও সময় নির্বাচন",
                        amountMinor: 3_000_000,
                        dueWeek: 4,
                        state: "approved",
                    },
                ],
                totalMinor: 3_000_000,
                agreementVersion: 1,
                checksum: "b".repeat(64),
            }),
            needle: "বাংলা সারসংক্ষেপ",
        },
        {
            kind: "estimate",
            html: estimateHtml({
                project: "ক্লিনিক বুকিং",
                snapshot: {
                    number: 7,
                    roles: [{ name: "ব্যাকএন্ড ডেভেলপার", hours: 70 }],
                    price: {
                        currency: "BDT",
                        low: { totalMinor: 12_000_000 },
                        high: { totalMinor: 18_000_000 },
                    },
                    priceBlocked: null,
                    issuedAt: new Date("2026-12-16T00:00:00.000Z"),
                    validityDays: 30,
                    full: { lowHours: 90, expectedHours: 120, highHours: 160 },
                    mvp: { lowHours: 60, expectedHours: 80, highHours: 110 },
                    confidence: { level: "মাঝারি", score: 78, reason: "কিছু উত্তর খোলা আছে।" },
                    scopePackNumber: 2,
                    libraryVersion: 3,
                    rateCardVersion: 1,
                } as unknown as EstimateSnapshotDoc,
            }),
            needle: "বাংলা সারসংক্ষেপ",
        },
        {
            kind: "invoice",
            html: invoiceHtml({
                number: "INV-BN-0001",
                kind: "invoice",
                billedTo: "রহিম ট্রেডার্স",
                purpose: "মাইলফলক ১ · বুকিং ফ্লো",
                amountMinor: 3_000_000,
                netMinor: 2_500_000,
                vatMinor: 500_000,
                vatRateBps: 2_000,
                vatLabel: "VAT ৫% (DEMO)",
                issuer: "স্কোপওয়াইজ (DEMO)",
                issuerBin: "DEMO-BIN",
                retentionYears: 6,
                issuedAt: "2026-12-16T00:00:00.000Z",
            }),
            needle: "বাংলা সারসংক্ষেপ",
        },
    ];

    it("renders Scope Pack, SRS, estimate and invoice PDFs with the bundled Bengali font", async () => {
        for (const template of templates) {
            const pdf = await renderPdf(template.html);
            expect(pdf.subarray(0, 5).toString("ascii")).toBe("%PDF-");
            const file = path.join(outputDir, `${template.kind}.pdf`);
            writeFileSync(file, pdf);

            if (hasPdfTools("pdffonts")) {
                const fonts = execFileSync("pdffonts", [file], { encoding: "utf8" });
                const bengaliLine = fonts.split("\n").find((line) => /bengali/i.test(line));
                expect(
                    bengaliLine,
                    `${template.kind} should embed Noto Sans Bengali`,
                ).toBeDefined();
                expect(bengaliLine).toMatch(/\byes\b/i);
            }
            if (hasPdfTools("pdftotext")) {
                const text = execFileSync("pdftotext", ["-enc", "UTF-8", file, "-"], {
                    encoding: "utf8",
                });
                // Shaping/positioning can add spaces at glyph-cluster boundaries in pdftotext output.
                const compact = text.replace(/\s+/g, "");
                expect(compact).toContain(template.needle.replace(/\s+/g, ""));
                expect(text).toMatch(/[\u0980-\u09FF]/);
                expect(text).not.toContain("\uFFFD");
            }
        }
    }, 60_000);
});
