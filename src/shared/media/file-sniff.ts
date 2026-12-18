/**
 * Server-side content sniffing for uploads (M2-T09 validation).
 *
 * Extension allowlists alone do not make a file safe: an executable can be
 * renamed `.png`, active-content formats (PDF/Office macros, SVG/HTML
 * polyglots) can smuggle scripts, and truncated headers can crash parsers
 * downstream. This module identifies the *actual* bytes with magic-number
 * checks and requires them to agree with the declared filename extension.
 *
 * Scope is intentionally narrow: enough to reject mismatches/false types
 * before storage. It is not antivirus (malware scanning is a separate
 * policy decision), not image decoding (decompression bombs remain a
 * storage/processing concern), and text detection is heuristic.
 */

export type SniffedKind =
    | "png"
    | "jpeg"
    | "gif"
    | "webp"
    | "pdf"
    | "zip"
    /** The old Word/Excel/PowerPoint container; X-FILE-01 allows `doc`, so its bytes are recognised. */
    | "ole"
    | "text"
    | "unknown";

const kinds_by_extension: Readonly<Record<string, SniffedKind>> = {
    png: "png",
    jpg: "jpeg",
    jpeg: "jpeg",
    gif: "gif",
    webp: "webp",
    pdf: "pdf",
    docx: "zip",
    xlsx: "zip",
    pptx: "zip",
    zip: "zip",
    doc: "ole",
    xls: "ole",
    ppt: "ole",
    txt: "text",
};

export const extensionKind = (filename: string | undefined): SniffedKind | undefined => {
    if (!filename) return undefined;
    const dot = filename.lastIndexOf(".");
    if (dot < 0) return undefined;
    return kinds_by_extension[filename.slice(dot + 1).toLowerCase()];
};

const startsWith = (bytes: Buffer, signature: readonly number[], offset = 0): boolean =>
    signature.every((byte, i) => bytes[offset + i] === byte);

const isMostlyText = (bytes: Buffer): boolean => {
    const sample = bytes.subarray(0, Math.min(bytes.length, 512));
    if (sample.includes(0)) return false;
    let printable = 0;
    for (const byte of sample) {
        if (
            byte === 9 ||
            byte === 10 ||
            byte === 13 ||
            (byte >= 32 && byte <= 126) ||
            byte >= 128
        ) {
            printable += 1;
        }
    }
    return sample.length === 0 || printable / sample.length > 0.95;
};

/** Identifies content by magic bytes; `unknown` for anything unrecognized. */
export const sniffKind = (bytes: Buffer): SniffedKind => {
    if (bytes.length >= 8 && startsWith(bytes, [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])) {
        return "png";
    }
    if (bytes.length >= 3 && startsWith(bytes, [0xff, 0xd8, 0xff])) return "jpeg";
    if (bytes.length >= 6 && /^GIF8[79]a$/.exec(bytes.subarray(0, 6).toString("ascii"))) {
        return "gif";
    }
    if (
        bytes.length >= 12 &&
        bytes.subarray(0, 4).toString("ascii") === "RIFF" &&
        bytes.subarray(8, 12).toString("ascii") === "WEBP"
    ) {
        return "webp";
    }
    if (bytes.length >= 5 && bytes.subarray(0, 5).toString("ascii") === "%PDF-") return "pdf";
    if (bytes.length >= 8 && startsWith(bytes, [0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1])) {
        return "ole";
    }
    if (bytes.length >= 4 && startsWith(bytes, [0x50, 0x4b, 0x03, 0x04])) return "zip";
    if (bytes.length >= 2 && startsWith(bytes, [0x50, 0x4b])) return "zip";
    if (isMostlyText(bytes)) return "text";
    return "unknown";
};

export type FileValidation =
    | { readonly ok: true; readonly kind: SniffedKind }
    | { readonly ok: false; readonly reason: string };

/**
 * Validates bytes against the declared filename (when given).
 * Unknown content and extension/content mismatches are rejected — an
 * executable renamed to `.png` must not reach storage.
 */
/** True when the name has a real suffix after a dot (`.env` and `notes` do not). */
const hasExtension = (filename: string | undefined): boolean => {
    if (!filename) return false;
    const dot = filename.lastIndexOf(".");
    return dot > 0 && dot < filename.length - 1;
};

export const validateFileBytes = (bytes: Buffer, filename: string | undefined): FileValidation => {
    const kind = sniffKind(bytes);
    if (kind === "unknown") {
        return { ok: false, reason: "The file type could not be verified. Use a supported file." };
    }
    const declared = extensionKind(filename);
    if (declared !== undefined && declared !== kind) {
        return {
            ok: false,
            reason: "The file content does not match its extension. Rename or re-export the file.",
        };
    }
    // A suffix outside the allowlist is rejected instead of being treated as
    // "unknown, so allow": `.exe`/`.html`/`.svg` payloads would otherwise be
    // stored whenever their bytes happened to sniff as a supported format.
    // Nameless files still pass on content alone.
    if (declared === undefined && hasExtension(filename)) {
        return {
            ok: false,
            reason: "The file extension is not supported. Use PDF, DOC, DOCX, TXT, PNG, JPG, JPEG, WEBP or GIF.",
        };
    }
    return { ok: true, kind };
};
