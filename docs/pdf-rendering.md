# PDF rendering and the bundled Bengali font

ScopeWise renders server-side PDFs with Chromium (`puppeteer-core`) from HTML produced by the document
templates. Bengali text is shaped and drawn with a **repository-managed** font so rendering does not depend on
a Bengali font being installed on the host, and fonts are never downloaded at runtime.

## Font

| Item                | Value                                                                                                                                   |
| ------------------- | --------------------------------------------------------------------------------------------------------------------------------------- |
| Family (documents)  | `ScopeWise Bengali` (also named in the document stack before the system fallbacks)                                                      |
| Font name           | **Noto Sans Bengali**                                                                                                                   |
| Version             | **3.011** (static hinted TrueType: Regular 400, Bold 700)                                                                               |
| Files               | `NotoSansBengali-Regular.ttf`, `NotoSansBengali-Bold.ttf`                                                                               |
| License             | **SIL Open Font License 1.1** — `fonts/OFL.txt` (Copyright 2022 The Noto Project Authors)                                               |
| Upstream source     | https://github.com/notofonts/bengali/releases/tag/NotoSansBengali-v3.011 (`NotoSansBengali-v3.011.zip` → `NotoSansBengali/hinted/ttf/`) |
| Mirror              | https://github.com/google/fonts/tree/main/ofl/notosansbengali                                                                           |
| Repository location | `src/shared/pdf/fonts/` (font files, `OFL.txt`, `README.md`)                                                                            |
| Build output        | `dist/src/shared/pdf/fonts/` (copied by `scripts/copy-pdf-assets.mjs` as part of `pnpm build`)                                          |

## Runtime loading mechanism

1. `src/shared/pdf/font.ts` reads both TTF files once per process (`readFileSync`) and caches two
   `@font-face` rules as base64 `data:font/ttf;base64,...` data URLs for weights 400 and 700.
   No network request and no filesystem path outside the bundle is used at render time.
2. `src/shared/pdf/chromium.ts` calls `embedPdfFontFace(html)` before acquiring a render slot, injecting a
   `<style data-scopewise-font="bengali">` block into the document head. The document templates in
   `src/modules/documents/documents.html.ts` and `invoice.html.ts` list `"ScopeWise Bengali"` first in the
   body font stack; the remaining families are fallbacks for previews and Latin text.
3. After `page.setContent(..., { waitUntil: "load" })`, the renderer explicitly waits for
   `document.fonts.load('12pt "ScopeWise Bengali"', ...)` and `document.fonts.ready`, and verifies that the
   registered face reached `loaded` before calling `page.pdf()`. The wait is bounded by the render timeout.
4. **Fail-safe behaviour:** if the bundled font files are missing/empty, `renderPdf` throws a 503
   (`ServiceUnavailableError`) before launching a browser; if the face does not load in Chromium, the render
   fails with 503 and the browser is closed in `finally`. It never silently prints a PDF with missing glyphs.
   Concurrency, queue, timeout and cleanup behaviour are unchanged.

## Supported document templates

All templates use the shared `page()` shell and therefore receive the bundled font:

- **Scope Pack** — `scopePackHtml` (`src/modules/documents/documents.html.ts`)
- **SRS / requirements** — `srsHtml` (`src/modules/documents/documents.html.ts`)
- **Estimate** — `estimateHtml` (`src/modules/documents/documents.html.ts`)
- **Invoice / credit note** — `invoiceHtml` (`src/modules/documents/invoice.html.ts`)

Tables use `break-inside: avoid` per row and headings use `break-after: avoid` so multi-page Bengali tables
and sections keep rows/headings intact across page breaks.

## Verification commands

Real Chromium is required (`CHROMIUM_EXECUTABLE_PATH`); `pdffonts`, `pdftotext`, `pdftoppm` and `pdfinfo`
(pdfpoppler) are used when available.

```bash
# Unit/regression tests (no browser needed; fake puppeteer asserts font injection, readiness,
# fail-closed 503, concurrency/queue/cleanup). Runs as part of pnpm verify.
pnpm exec vitest run tests/unit/pdf-rendering.test.ts tests/unit/pdf-font.test.ts tests/unit/documents.test.ts

# Real Chromium Bengali verification of all four templates, writing PDFs and page-1 PNGs.
# --clean-fontconfig points Chromium at a temporary fontconfig exposing only DejaVu (no Bengali
# system font), proving the repository font is what renders.
pnpm build
CHROMIUM_EXECUTABLE_PATH=/path/to/chrome pnpm pdf:bangla -- --clean-fontconfig --out .pdf-bangla-out

# Same real-Chromium test through vitest (skipped when CHROMIUM_EXECUTABLE_PATH is unset).
CHROMIUM_EXECUTABLE_PATH=/path/to/chrome pnpm exec vitest run tests/integration/pdf-bangla.test.ts
```

`pnpm pdf:bangla` checks for each PDF: valid `%PDF-` header, `pdffonts` lists an embedded
`NotoSansBengali-*` CID TrueType subset, `pdftotext -enc UTF-8` retains Bengali Unicode with no replacement
characters, and `pdftoppm` rasterizes page 1 to PNG for visual inspection. The script exits non-zero on any
failure and writes `report.json` to the output directory.

### Manual visual inspection procedure

Text extraction is not proof of visual correctness. After running `pnpm pdf:bangla`:

1. Open the PNGs in `.pdf-bangla-out/` (`scope-pack-1.png`, `srs-1.png`, `estimate-1.png`,
   `invoice-1.png`), or render every page with
   `pdftoppm -png -r 96 <file>.pdf out` (for multi-page Scope Pack/SRS fixtures render pages 2+ as well).
2. Confirm Bengali headings, paragraphs, table cells, Bengali numerals and mixed Bengali/English lines
   show properly shaped conjuncts and matras — no `□` tofu boxes, no replacement characters, no clipped
   or overlapping text.
3. Confirm multi-page tables repeat their header and no row is sliced across a page boundary, and
   headings are not orphaned at the bottom of a page.
4. Compare the font list in `report.json`/`pdffonts` (Noto Sans Bengali Regular/Bold, embedded, subset).

## Known limitations

- `pdftotext` prints Bengali text with spaces inserted at some glyph-cluster boundaries (a shaping /
  positioning artifact of extracting from positioned glyph runs). The Bengali Unicode code points are
  retained in order; verification compares text with whitespace normalized and relies on raster inspection
  for visual correctness.
- Only the Bengali family is bundled. Latin/punctuation text keeps the existing system sans-serif fallback
  (`Arial, sans-serif`, resolving to DejaVu Sans on the clean Linux Chromium environment), preserving the
  previous Latin rendering and layout.
- PDFs embed font subsets (plain text is not searchable without the `ToUnicode` map Chromium emits; the
  embedded subsets are CID TrueType and were verified with `pdffonts` and `pdftotext`).
- The bundled font covers Bengali (including Bengali digits and signs) and does not add other scripts.
- Real visual checks require a Chromium executable and Poppler tools; without them the automated suite
  covers registration, readiness/fail-closed logic and mocked admission only.
