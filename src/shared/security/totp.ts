import { createHmac, randomBytes, timingSafeEqual } from "node:crypto";

const alphabet = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const period_seconds = 30;
const digits = 6;

export const base32Encode = (bytes: Uint8Array): string => {
    let bits = 0;
    let value = 0;
    let out = "";
    for (const byte of bytes) {
        value = (value << 8) | byte;
        bits += 8;
        while (bits >= 5) {
            out += alphabet[(value >>> (bits - 5)) & 31];
            bits -= 5;
        }
    }
    if (bits > 0) out += alphabet[(value << (5 - bits)) & 31];
    return out;
};

export const base32Decode = (text: string): Buffer => {
    let bits = 0;
    let value = 0;
    const out: number[] = [];
    for (const char of text.replace(/[\s=-]/g, "").toUpperCase()) {
        const index = alphabet.indexOf(char);
        if (index < 0) throw new Error("Invalid base32 character");
        value = (value << 5) | index;
        bits += 5;
        if (bits >= 8) {
            out.push((value >>> (bits - 8)) & 255);
            bits -= 8;
        }
    }
    return Buffer.from(out);
};

/** 160-bit secret, the size RFC 4226 recommends for HMAC-SHA1. */
export const generateTotpSecret = (): string => base32Encode(randomBytes(20));

export const timeStep = (at: Date): number => Math.floor(at.getTime() / 1000 / period_seconds);

/** RFC 6238 (SHA-1, 30 s, 6 digits). */
export const totpAt = (secret: string, step: number): string => {
    const counter = Buffer.alloc(8);
    counter.writeBigUInt64BE(BigInt(step));
    const hmac = createHmac("sha1", base32Decode(secret)).update(counter).digest();
    const offset = hmac[hmac.length - 1]! & 15;
    const binary =
        ((hmac[offset]! & 0x7f) << 24) |
        (hmac[offset + 1]! << 16) |
        (hmac[offset + 2]! << 8) |
        hmac[offset + 3]!;
    return String(binary % 10 ** digits).padStart(digits, "0");
};

const sameCode = (a: string, b: string): boolean =>
    a.length === b.length && timingSafeEqual(Buffer.from(a), Buffer.from(b));

/**
 * The matching time step within one step either side of `now`, or null. A step at or before
 * `afterStep` is refused, so a code cannot be used twice.
 */
export const verifyTotp = (
    secret: string,
    code: string,
    now: Date = new Date(),
    afterStep = -1,
): number | null => {
    if (!/^\d{6}$/.test(code)) return null;
    const current = timeStep(now);
    let match: number | null = null;
    for (const step of [current - 1, current, current + 1]) {
        if (sameCode(totpAt(secret, step), code) && step > afterStep) match = step;
    }
    return match;
};

export const otpauthUrl = (input: {
    readonly secret: string;
    readonly account: string;
    readonly issuer: string;
}): string => {
    const label = encodeURIComponent(`${input.issuer}:${input.account}`);
    const query = new URLSearchParams({
        secret: input.secret,
        issuer: input.issuer,
        algorithm: "SHA1",
        digits: String(digits),
        period: String(period_seconds),
    });
    return `otpauth://totp/${label}?${query.toString()}`;
};
