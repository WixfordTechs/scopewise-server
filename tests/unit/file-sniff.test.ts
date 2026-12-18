import { describe, expect, it } from "vitest";
import { sniffKind, validateFileBytes } from "@shared/media/file-sniff.js";

const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00]);
const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10]);
const pdf = Buffer.from("%PDF-1.7\n%comment");
const zip = Buffer.from([0x50, 0x4b, 0x03, 0x04, 0x14, 0x00]);
const exe = Buffer.from([0x4d, 0x5a, 0x90, 0x00, 0x03, 0x00]);
const text = Buffer.from("hello world\nplain text");

describe("sniffKind", () => {
    it("identifies formats by magic bytes", () => {
        expect(sniffKind(png)).toBe("png");
        expect(sniffKind(jpeg)).toBe("jpeg");
        expect(sniffKind(pdf)).toBe("pdf");
        expect(sniffKind(zip)).toBe("zip");
        expect(sniffKind(Buffer.from("GIF89a...."))).toBe("gif");
        expect(sniffKind(Buffer.from("RIFF....WEBP"))).toBe("webp");
        expect(sniffKind(text)).toBe("text");
    });

    it("returns unknown for executables and binary garbage", () => {
        expect(sniffKind(exe)).toBe("unknown");
        expect(sniffKind(Buffer.from([0x00, 0x01, 0x02, 0x00]))).toBe("unknown");
    });
});

describe("validateFileBytes", () => {
    it("accepts matching extension and content", () => {
        expect(validateFileBytes(png, "avatar.png").ok).toBe(true);
        expect(validateFileBytes(pdf, "doc.pdf").ok).toBe(true);
        expect(validateFileBytes(zip, "bundle.docx").ok).toBe(true);
        expect(validateFileBytes(text, "notes.txt").ok).toBe(true);
    });

    it("accepts known content without a filename", () => {
        expect(validateFileBytes(png, undefined).ok).toBe(true);
    });

    it("rejects a real extension outside the allowlist even when content is supported", () => {
        // `.exe`/`.html` bytes are unsupported anyway; the interesting case is
        // a supported payload stored under a non-allowlisted suffix.
        const renamed = validateFileBytes(png, "avatar.exe");
        expect(renamed.ok).toBe(false);
        if (!renamed.ok) expect(renamed.reason).toContain("extension is not supported");

        expect(validateFileBytes(png, "page.html").ok).toBe(false);
        expect(validateFileBytes(png, "vector.svg").ok).toBe(false);
        // No suffix / dotfile: content-only check still applies.
        expect(validateFileBytes(png, "avatar").ok).toBe(true);
        expect(validateFileBytes(png, ".env").ok).toBe(true);
        // Case-insensitive allowlisted suffixes remain accepted.
        expect(validateFileBytes(png, "AVATAR.PNG").ok).toBe(true);
    });

    it("rejects extension/content mismatch (spoofed upload)", () => {
        const result = validateFileBytes(exe, "avatar.png");
        expect(result.ok).toBe(false);
        const mismatch = validateFileBytes(text, "avatar.png");
        expect(mismatch.ok).toBe(false);
        if (!mismatch.ok) expect(mismatch.reason).toContain("does not match");
    });
});
