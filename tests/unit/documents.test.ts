import { Types } from "mongoose";
import { describe, expect, it } from "vitest";
import { estimateHtml, scopePackHtml, srsHtml } from "@modules/documents/documents.html.js";
import { invoiceHtml } from "@modules/documents/invoice.html.js";
import type { ScopePackDoc } from "@modules/scope/models/scope-pack.model.js";
import type { EstimateSnapshotDoc } from "@modules/estimate/models/estimate-snapshot.model.js";

/**
 * R5-05 (D9, M9-T17): the documents are built from stored records, print exact money, and carry real Bengali text —
 * conjuncts included — with the language declared so the renderer shapes them instead of drawing boxes.
 */
const pack = (over: Partial<ScopePackDoc> = {}): ScopePackDoc =>
    ({
        _id: new Types.ObjectId(),
        briefId: new Types.ObjectId(),
        number: 2,
        status: "locked",
        answers: {},
        items: [
            {
                itemId: "i1",
                featureKey: "booking",
                name: "Booking flow",
                status: "included",
                questionId: "q1",
                note: null,
                mvp: true,
            },
        ],
        features: [],
        openQuestions: [
            { questionId: "q9", text: "Who reschedules a booking after the first reminder?" },
        ],
        checksum: "a".repeat(64),
        lockedAt: new Date("2026-12-16T10:00:00.000Z"),
        supersededAt: null,
        createdAt: new Date("2026-12-16T10:00:00.000Z"),
        ...over,
    }) as ScopePackDoc;

describe("the documents a project prints", () => {
    it("prints the locked Scope Pack with its Bengali guidance and no float money", () => {
        const html = scopePackHtml({
            pack: pack(),
            project: "Clinic booking",
            briefLanguage: "bn",
        });
        expect(html).toContain("<!doctype html>");
        // Bengali is shaped by the browser only when the language and a capable font are named.
        expect(html).toContain('<html lang="bn">');
        expect(html).toContain("Noto Sans Bengali");
        expect(html).toContain("Booking flow");
        expect(html).toContain("Scope Pack · version 02");
        expect(html).toContain("a".repeat(64));
        expect(html).toContain("এই স্কোপ প্যাকটি");
        // Real conjuncts, not separate code points: ক্ষ and ষ্ঠ appear as single clusters above.
        expect(html).toContain("নির্দেশিকা");
    });

    it("prints the requirements with milestones, exact amounts and the agreement version", () => {
        const html = srsHtml({
            project: "Clinic booking",
            client: "Rahim Traders",
            agency: "Studio One",
            scope: ["Booking", "Reminders"],
            milestones: [
                {
                    number: 1,
                    scope: "Booking flow",
                    amountMinor: 30_000_000,
                    dueWeek: 4,
                    state: "approved",
                },
                {
                    number: 2,
                    scope: "Admin console",
                    amountMinor: 30_000_000,
                    dueWeek: null,
                    state: "planned",
                },
            ],
            totalMinor: 60_000_000,
            agreementVersion: 2,
            checksum: "b".repeat(64),
        });
        expect(html).toContain("300000.00 BDT");
        expect(html).toContain("Total: 600000.00 BDT");
        expect(html).toContain("week 4");
        expect(html).toContain("Agreement version 2");
        expect(html).toContain("Software requirements");
        // The delivery rules the owner decided are in the document, not just in the app.
        expect(html).toContain("Two revisions per milestone");
        expect(html).toContain("Fourteen days of silence");
        expect(html).toContain("বাংলা সারসংক্ষেপ");
    });

    it("prints an estimate as indicative and says when no number is shown", () => {
        const snapshot = {
            _id: new Types.ObjectId(),
            briefId: new Types.ObjectId(),
            number: 7,
            status: "current",
            scopePackNumber: 2,
            scopePackChecksum: "c".repeat(64),
            libraryVersion: 3,
            libraryChecksum: "d".repeat(64),
            rateCardVersion: 1,
            inputs: { featureKeys: [], mvpKeys: [], openQuestions: 1, integ: null, answers: {} },
            risk: 10,
            full: { expectedHours: 120, lowHours: 90, highHours: 160 },
            mvp: { expectedHours: 80, lowHours: 60, highHours: 110 },
            roles: [{ name: "Backend", hours: 70 }],
            drivers: [],
            timelineWeeks: [6, 9] as [number, number],
            confidence: {
                score: 78,
                level: "med",
                gate: "number",
                reason: "Some answers are open.",
            },
            price: {
                currency: "BDT",
                exponent: 2,
                rateCardVersion: 1,
                rounding: "half_up",
                pmShareBps: 1000,
                low: { lines: [], pmMinor: 0, totalMinor: 12_000_000 },
                high: { lines: [], pmMinor: 0, totalMinor: 18_000_000 },
            },
            priceBlocked: null,
            coefficients: {},
            validityDays: 30,
            issuedAt: new Date("2026-12-16T00:00:00.000Z"),
            supersededAt: null,
            createdAt: new Date("2026-12-16T00:00:00.000Z"),
        } as unknown as EstimateSnapshotDoc;
        const html = estimateHtml({ snapshot, project: "Clinic booking" });
        expect(html).toContain("Indicative estimate · #7");
        expect(html).toContain("120000.00 BDT");
        expect(html).toContain("180000.00 BDT");
        expect(html).toContain("120.0 h");
        expect(html).toContain("Indicative, not a binding quotation");
        expect(html).toContain("Scope Pack v2");
        expect(html).toContain("বাংলা সারসংক্ষেপ");

        const blocked = estimateHtml({
            snapshot: {
                ...snapshot,
                price: null,
                priceBlocked: { row: "rate", reason: "No rate card is published." },
            },
            project: "Clinic booking",
        });
        expect(blocked).toContain("No price is shown: No rate card is published.");
    });

    it("escapes what a customer wrote, so a document cannot carry markup", () => {
        const html = srsHtml({
            project: "<script>alert(1)</script>",
            client: "Rahim & Sons",
            agency: "Studio One",
            scope: ["<b>bold</b>"],
            milestones: [],
            totalMinor: 0,
            agreementVersion: null,
            checksum: null,
        });
        expect(html).not.toContain("<script>alert(1)</script>");
        expect(html).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");
        expect(html).toContain("Rahim &amp; Sons");
        expect(html).toContain("&lt;b&gt;bold&lt;/b&gt;");
        expect(html).toContain("No agreement version exists");
    });
});

describe("invoice and credit note documents", () => {
    it("prints a VAT-inclusive invoice with the DEMO issuer snapshot and Bengali summary", () => {
        const html = invoiceHtml({
            number: "INV-ABC123-01",
            kind: "invoice",
            billedTo: "Client Co",
            purpose: "M1 · Portal",
            amountMinor: 1_150_000,
            netMinor: 1_000_000,
            vatMinor: 150_000,
            vatRateBps: 1500,
            vatLabel: "15% VAT (DEMO)",
            issuer: "ScopeWise (DEMO)",
            issuerBin: "DEMO-BIN-0000000000",
            retentionYears: 6,
            issuedAt: "2026-12-19T00:00:00.000Z",
        });
        expect(html).toContain("Invoice · INV-ABC123-01");
        expect(html).toContain("ScopeWise (DEMO)");
        expect(html).toContain("DEMO-BIN-0000000000");
        expect(html).toContain("15% VAT (DEMO)");
        expect(html).toContain("11500.00 BDT");
        expect(html).toContain("10000.00 BDT");
        expect(html).toContain("1500.00 BDT");
        expect(html).toContain("6 years");
        expect(html).toContain("বাংলা সারসংক্ষেপ");
    });

    it("marks a credit note as such", () => {
        const html = invoiceHtml({
            number: "CN-ABC123-01",
            kind: "credit_note",
            billedTo: "Client Co",
            purpose: "Credit note · M1 · Portal",
            amountMinor: 100_000,
            netMinor: 86_957,
            vatMinor: 13_043,
            vatRateBps: 1500,
            vatLabel: "15% VAT (DEMO)",
            issuer: "ScopeWise (DEMO)",
            issuerBin: "DEMO-BIN-0000000000",
            retentionYears: 6,
            issuedAt: "2026-12-19T00:00:00.000Z",
        });
        expect(html).toContain("Credit note · CN-ABC123-01");
        expect(html).toContain("ক্রেডিট নোট");
    });
});
