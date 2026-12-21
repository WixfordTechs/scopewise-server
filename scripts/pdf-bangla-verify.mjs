// Real Chromium Bengali PDF verification.
//
//   pnpm build
//   CHROMIUM_EXECUTABLE_PATH=/path/to/chrome pnpm pdf:bangla
//   pnpm pdf:bangla -- --out .pdf-bangla-out --clean-fontconfig
//
// Renders the four production document templates (Scope Pack, SRS, estimate, invoice) with realistic Bengali
// and mixed Bengali/English content through the real `dist/shared/pdf/chromium.js` renderer, checks the PDF is
// valid, embeds the bundled Noto Sans Bengali font, preserves Bengali Unicode in extracted text, and
// rasterizes pages for visual inspection when `pdftoppm` is available. With `--clean-fontconfig` Chromium runs
// against a temporary fontconfig that exposes only DejaVu (no Bengali system font), proving the repository
// font is what renders.
//
// Exits non-zero on a failed check. If Chromium or the built dist is missing it reports the missing
// prerequisite and exits 2.
import { execFileSync, spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");

const options = {
    chromium: process.env.CHROMIUM_EXECUTABLE_PATH ?? "",
    out: process.env.PDF_BANGLA_OUT ?? path.join(root, ".pdf-bangla-out"),
    cleanFontconfig: process.env.PDF_BANGLA_CLEAN_FONTCONFIG === "1",
};

const args = process.argv.slice(2);
for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    const next = () => {
        const value = args[index + 1];
        if (value === undefined) throw new Error(`${arg} needs a value`);
        index += 1;
        return value;
    };
    if (arg === "--chromium") options.chromium = next();
    else if (arg === "--out") options.out = next();
    else if (arg === "--clean-fontconfig") options.cleanFontconfig = true;
    else throw new Error(`Unknown argument: ${arg}`);
}

const main = async () => {
    if (options.chromium) options.chromium = path.resolve(options.chromium);
    if (!options.chromium || !existsSync(options.chromium)) {
        console.error(
            JSON.stringify(
                {
                    ok: false,
                    missingPrerequisite: "CHROMIUM_EXECUTABLE_PATH",
                    message:
                        "Set CHROMIUM_EXECUTABLE_PATH (or pass --chromium) to a real Chromium executable; Bengali PDF verification was not run.",
                },
                null,
                2,
            ),
        );
        process.exitCode = 2;
        return;
    }
    const distChromium = path.join(root, "dist/src/shared/pdf/chromium.js");
    if (!existsSync(distChromium)) {
        console.error(
            JSON.stringify(
                {
                    ok: false,
                    missingPrerequisite: "dist/src/shared/pdf/chromium.js",
                    message: "Run `pnpm build` before the Bengali PDF verification script.",
                },
                null,
                2,
            ),
        );
        process.exitCode = 2;
        return;
    }

    let tempFontconfigDir;
    if (options.cleanFontconfig) {
        // Only DejaVu: Latin works, but there is no Bengali system font anywhere in this fontconfig.
        tempFontconfigDir = await mkdtemp(path.join(os.tmpdir(), "scopewise-fontconfig-"));
        const configPath = path.join(tempFontconfigDir, "fonts.conf");
        await writeFile(
            configPath,
            `<?xml version="1.0"?>
<!DOCTYPE fontconfig SYSTEM "fonts.dtd">
<fontconfig>
  <dir>/usr/share/fonts/truetype/dejavu</dir>
  <cachedir>${path.join(tempFontconfigDir, "cache")}</cachedir>
</fontconfig>
`,
        );
        process.env.FONTCONFIG_FILE = configPath;
        process.env.FONTCONFIG_PATH = tempFontconfigDir;
        const listed = spawnSync("fc-list", [":lang=bn"], {
            encoding: "utf8",
            env: process.env,
        });
        if (listed.status === 0 && listed.stdout.trim().length > 0) {
            throw new Error(`clean fontconfig still exposes Bengali fonts:\n${listed.stdout}`);
        }
    }

    process.env.CHROMIUM_EXECUTABLE_PATH = options.chromium;
    process.env.PDF_RENDER_CONCURRENCY = "1";
    process.env.NODE_ENV = "test";
    process.env.LOG_LEVEL = "silent";
    process.env.MONGODB_URI ??= "mongodb://127.0.0.1:1/never_connected";

    const [{ renderPdf }, { scopePackHtml, srsHtml, estimateHtml }, { invoiceHtml }] =
        await Promise.all([
            import(pathToFileURL(distChromium).href),
            import(
                pathToFileURL(path.join(root, "dist/src/modules/documents/documents.html.js")).href
            ),
            import(
                pathToFileURL(path.join(root, "dist/src/modules/documents/invoice.html.js")).href
            ),
        ]);

    await mkdir(options.out, { recursive: true });

    const longBengaliParagraph =
        "এই নথিটি ক্লায়েন্ট ও এজেন্সির মধ্যে সম্মত পরিধি, মাইলফলক, সময়সীমা এবং মূল্যের সংরক্ষিত রেকর্ড। " +
        "প্রতিটি অঙ্ক ও প্রতিটি ধাপ পূর্বে অনুমোদিত তথ্য থেকে নেওয়া হয়েছে এবং পরে কোনো পরিবর্তন হলে নতুন সংস্করণ তৈরি হবে। " +
        "বাংলা লেখা, ইংরেজি শব্দ, সংখ্যা ১২৩৪৫৬৭৮৯০ এবং বিরামচিহ্ন — দাঁড়ি। প্রশ্নবোধক চিহ্ন? বিস্ময়বোধক চিহ্ন!";

    const longMixedNote =
        "Booking flow ধাপ ১: রোগীর নাম, মোবাইল নম্বর ও সময় নির্বাচন; SMS রিমাইন্ডার ২৪ ঘণ্টা আগে পাঠানো হবে। " +
        "Refund policy: আংশিক ফেরত শুধুমাত্র ৭ দিনের মধ্যে; admin console থেকে অনুমোদন প্রয়োজন।";

    const scopeItems = Array.from({ length: 34 }, (_, index) => ({
        itemId: `i${index}`,
        featureKey: `feature-${index}`,
        name: `বৈশিষ্ট্য ${index + 1} · ${index % 2 === 0 ? "রোগী ব্যবস্থাপনা" : "Booking & reminders"}`,
        status: index % 3 === 0 ? "included" : "optional",
        questionId: `q${index}`,
        note:
            index % 4 === 0
                ? longMixedNote
                : index % 2 === 0
                  ? "ক্লায়েন্টের সাথে নিশ্চিত করা হয়েছে"
                  : null,
        mvp: index < 6,
    }));

    const templates = [
        {
            kind: "scope-pack",
            expected: ["স্কোপ", "বাংলা নির্দেশিকা", "রোগী ব্যবস্থাপনা", "ScopeWise"],
            html: scopePackHtml({
                pack: {
                    number: 2,
                    items: scopeItems,
                    openQuestions: [
                        { questionId: "q1", text: "প্রথম রিমাইন্ডারের পরে কে সময় পরিবর্তন করবে?" },
                        {
                            questionId: "q2",
                            text: "রিফান্ড আংশিক হবে, নাকি সম্পূর্ণ? (Refund policy)",
                        },
                        { questionId: "q3", text: longBengaliParagraph },
                    ],
                    checksum: "a".repeat(64),
                    lockedAt: new Date("2026-12-16T10:00:00.000Z"),
                },
                project: "ক্লিনিক বুকিং প্ল্যাটফর্ম (Clinic Booking)",
                briefLanguage: "bn",
            }),
        },
        {
            kind: "srs",
            expected: ["Software requirements", "বাংলা সারসংক্ষেপ", "মাইলফলক", "সম্মত পরিধি"],
            html: srsHtml({
                project: "ক্লিনিক বুকিং প্ল্যাটফর্ম",
                client: "রহিম ট্রেডার্স (Rahim Traders)",
                agency: "স্টুডিও ওয়ান (Studio One)",
                scope: [
                    longBengaliParagraph,
                    "রোগীর অ্যাপয়েন্টমেন্ট বুকিং ও SMS রিমাইন্ডার",
                    "Admin console: ডাক্তার, সময়সূচি ও রিপোর্ট ব্যবস্থাপনা",
                    "Mixed English and বাংলা: booking, reminders, reports এবং invoice প্রস্তুতি",
                ],
                milestones: Array.from({ length: 10 }, (_, index) => ({
                    number: index + 1,
                    scope: `মাইলফলক ${index + 1}: ${index % 2 === 0 ? "বুকিং ফ্লো" : "Admin console"} — ${longMixedNote}`,
                    amountMinor: 1_250_000 + index * 100_000,
                    dueWeek: index % 3 === 0 ? null : index + 2,
                    state:
                        index % 3 === 0 ? "planned" : index % 3 === 1 ? "in_progress" : "approved",
                })),
                totalMinor: 20_000_000,
                agreementVersion: 2,
                checksum: "b".repeat(64),
            }),
        },
        {
            kind: "estimate",
            expected: ["নির্দেশক", "বাংলা সারসংক্ষেপ", "অনুমান", "ScopeWise"],
            html: estimateHtml({
                project: "ক্লিনিক বুকিং প্ল্যাটফর্ম (Estimate)",
                snapshot: {
                    number: 7,
                    roles: [
                        { name: "ব্যাকএন্ড ডেভেলপার (Backend)", hours: 70 },
                        { name: "ফ্রন্টএন্ড ডেভেলপার (Frontend)", hours: 40 },
                        { name: "কোয়ালিটি অ্যাসুরেন্স (QA)", hours: 10 },
                    ],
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
                    confidence: {
                        level: "মাঝারি (med)",
                        score: 78,
                        reason: `কিছু উত্তর এখনো খোলা আছে। ${longBengaliParagraph}`,
                    },
                    scopePackNumber: 2,
                    libraryVersion: 3,
                    rateCardVersion: 1,
                },
            }),
        },
        {
            kind: "invoice",
            expected: ["ইনভয়েস", "বাংলা সারসংক্ষেপ", "রহিম ট্রেডার্স", "VAT"],
            html: invoiceHtml({
                number: "INV-BN-0001",
                kind: "invoice",
                billedTo: "রহিম ট্রেডার্স (Rahim Traders), ঢাকা ১২০৭",
                purpose: `মাইলফলক ১ · বুকিং ফ্লো ও রিমাইন্ডার — ${longMixedNote}`,
                amountMinor: 3_000_000,
                netMinor: 2_500_000,
                vatMinor: 500_000,
                vatRateBps: 2_000,
                vatLabel: "VAT ৫% (DEMO)",
                issuer: "স্কোপওয়াইজ (ScopeWise DEMO)",
                issuerBin: "DEMO-BIN-0000000000",
                retentionYears: 6,
                issuedAt: "2026-12-16T00:00:00.000Z",
            }),
        },
    ];

    const has = (binary) => spawnSync("which", [binary], { encoding: "utf8" }).status === 0;
    const hasPdffonts = has("pdffonts");
    const hasPdftotext = has("pdftotext");
    const hasPdftoppm = has("pdftoppm");

    const failures = [];
    const results = [];

    for (const template of templates) {
        const pdf = await renderPdf(template.html);
        const file = path.join(options.out, `${template.kind}.pdf`);
        await writeFile(file, pdf);
        const header = pdf.subarray(0, 5).toString("ascii");
        if (!header.startsWith("%PDF-") || pdf.byteLength < 1_000) {
            failures.push(`${template.kind}: output is not a valid PDF (${pdf.byteLength} bytes)`);
        }
        const entry = {
            kind: template.kind,
            file,
            bytes: pdf.byteLength,
            validHeader: header.startsWith("%PDF-"),
        };

        if (hasPdffonts) {
            const fonts = execFileSync("pdffonts", [file], { encoding: "utf8" });
            entry.pdffonts = fonts.trim().split("\n");
            const lines = fonts.split("\n");
            const fontLines = lines.filter((line) => /bengali/i.test(line));
            if (fontLines.length === 0) {
                failures.push(`${template.kind}: pdffonts does not list the bundled Bengali font`);
            }
            const embedded = lines.filter((line) => /bengali/i.test(line) && /\byes\b/i.test(line));
            if (embedded.length === 0) {
                failures.push(`${template.kind}: Bengali font is not embedded`);
            }
        }

        if (hasPdftotext) {
            const text = execFileSync("pdftotext", ["-enc", "UTF-8", file, "-"], {
                encoding: "utf8",
            });
            entry.extractedTextBytes = text.length;
            // Bengali shaping/positioning can make pdftotext insert spaces at glyph-cluster boundaries, so
            // compare with whitespace stripped; the Bengali code points themselves must all survive.
            const compact = text.replace(/\s+/g, "");
            for (const needle of template.expected) {
                const expectedCompact = needle.replace(/\s+/g, "");
                if (!compact.includes(expectedCompact)) {
                    failures.push(`${template.kind}: extracted text is missing "${needle}"`);
                }
            }
            // Bengali glyphs must survive extraction as Bengali Unicode, not replacement characters.
            if (!/[\u0980-\u09FF]/.test(text)) {
                failures.push(`${template.kind}: extracted text contains no Bengali Unicode`);
            }
            if (text.includes("\uFFFD")) {
                failures.push(`${template.kind}: extracted text contains replacement characters`);
            }
        }

        if (hasPdftoppm) {
            const pngPrefix = path.join(options.out, template.kind);
            execFileSync("pdftoppm", ["-png", "-r", "96", "-f", "1", "-l", "1", file, pngPrefix]);
            entry.pageOneImage = `${pngPrefix}-1.png`;
        }

        results.push(entry);
    }

    const report = {
        ok: failures.length === 0,
        generatedAt: new Date().toISOString(),
        chromiumExecutable: options.chromium,
        chromiumVersion: execFileSync(options.chromium, ["--version"], { encoding: "utf8" }).trim(),
        cleanFontconfig: options.cleanFontconfig,
        tools: { pdffonts: hasPdffonts, pdftotext: hasPdftotext, pdftoppm: hasPdftoppm },
        templates: results,
        failures,
    };
    await writeFile(path.join(options.out, "report.json"), JSON.stringify(report, null, 2));
    console.log(JSON.stringify(report, null, 2));

    if (tempFontconfigDir) await rm(tempFontconfigDir, { recursive: true, force: true });
    process.exitCode = failures.length === 0 ? 0 : 1;
};

main().catch((error) => {
    console.error(
        JSON.stringify(
            { ok: false, error: error instanceof Error ? error.message : String(error) },
            null,
            2,
        ),
    );
    process.exitCode = 1;
});
