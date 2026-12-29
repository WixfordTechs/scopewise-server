# Bundled PDF font

- **Font:** Noto Sans Bengali 3.011 (static hinted TrueType: Regular 400 and Bold 700)
- **Upstream release:** https://github.com/notofonts/bengali/releases/tag/NotoSansBengali-v3.011
  (`NotoSansBengali-v3.011.zip` → `NotoSansBengali/hinted/ttf/NotoSansBengali-Regular.ttf` and
  `NotoSansBengali-Bold.ttf`)
- **Mirror:** https://github.com/google/fonts/tree/main/ofl/notosansbengali
- **License:** SIL Open Font License 1.1 — see `OFL.txt` in this directory.

This font is embedded into every PDF-generating HTML page by
`src/shared/pdf/font.ts` as base64 `@font-face` data URLs, so PDF rendering
does not depend on any system-installed Bengali font. Do not rename or remove
the font files or `OFL.txt`; `scripts/copy-pdf-assets.mjs` copies this
directory into `dist` on build.
