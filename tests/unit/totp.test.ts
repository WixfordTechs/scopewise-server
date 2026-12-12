import { describe, expect, it } from "vitest";
import { seal, unseal } from "@shared/security/secret-box.js";
import {
    base32Decode,
    base32Encode,
    generateTotpSecret,
    otpauthUrl,
    timeStep,
    totpAt,
    verifyTotp,
} from "@shared/security/totp.js";

// RFC 6238 appendix B, SHA-1 secret "12345678901234567890" (six digits are the last six).
const rfcSecret = base32Encode(Buffer.from("12345678901234567890"));
const at = (seconds: number) => new Date(seconds * 1000);

describe("totp", () => {
    it("matches the RFC 6238 test vectors", () => {
        expect(totpAt(rfcSecret, timeStep(at(59)))).toBe("287082");
        expect(totpAt(rfcSecret, timeStep(at(1111111109)))).toBe("081804");
        expect(totpAt(rfcSecret, timeStep(at(1234567890)))).toBe("005924");
        expect(totpAt(rfcSecret, timeStep(at(2000000000)))).toBe("279037");
    });

    it("round-trips base32 and rejects bad characters", () => {
        const bytes = Buffer.from([0, 1, 2, 250, 251, 252, 253]);
        expect(base32Decode(base32Encode(bytes))).toEqual(bytes);
        expect(base32Decode("gezd gnbv-gy3t")).toEqual(base32Decode("GEZDGNBVGY3T"));
        expect(() => base32Decode("0189")).toThrow();
        expect(generateTotpSecret()).toMatch(/^[A-Z2-7]{32}$/);
    });

    it("accepts one step either side and nothing further", () => {
        const now = at(1_000_000);
        const step = timeStep(now);
        for (const offset of [-1, 0, 1]) {
            expect(verifyTotp(rfcSecret, totpAt(rfcSecret, step + offset), now)).toBe(
                step + offset,
            );
        }
        expect(verifyTotp(rfcSecret, totpAt(rfcSecret, step + 2), now)).toBeNull();
        expect(verifyTotp(rfcSecret, totpAt(rfcSecret, step - 2), now)).toBeNull();
    });

    it("refuses a step that was already used", () => {
        const now = at(1_000_000);
        const step = timeStep(now);
        const code = totpAt(rfcSecret, step);
        expect(verifyTotp(rfcSecret, code, now, step - 1)).toBe(step);
        expect(verifyTotp(rfcSecret, code, now, step)).toBeNull();
    });

    it("refuses malformed codes", () => {
        for (const code of ["", "12345", "1234567", "abcdef", "12 345"]) {
            expect(verifyTotp(rfcSecret, code)).toBeNull();
        }
    });

    it("builds an otpauth link", () => {
        const url = new URL(
            otpauthUrl({ secret: "ABC", account: "a@b.co", issuer: "ScopeWise Admin" }),
        );
        expect(url.protocol).toBe("otpauth:");
        expect(url.hostname).toBe("totp");
        expect(decodeURIComponent(url.pathname)).toBe("/ScopeWise Admin:a@b.co");
        expect(url.searchParams.get("secret")).toBe("ABC");
        expect(url.searchParams.get("issuer")).toBe("ScopeWise Admin");
        expect(url.searchParams.get("digits")).toBe("6");
        expect(url.searchParams.get("period")).toBe("30");
    });
});

describe("secret box", () => {
    it("encrypts and decrypts, with a fresh nonce each time", () => {
        const a = seal("JBSWY3DPEHPK3PXP", "key-one");
        const b = seal("JBSWY3DPEHPK3PXP", "key-one");
        expect(a).not.toBe(b);
        expect(a).not.toContain("JBSWY3DPEHPK3PXP");
        expect(unseal(a, "key-one")).toBe("JBSWY3DPEHPK3PXP");
    });

    it("fails on a wrong key or a tampered value", () => {
        const sealed = seal("secret", "key-one");
        expect(() => unseal(sealed, "key-two")).toThrow();
        const [iv, tag, body] = sealed.split(".");
        const flipped = Buffer.from(body!, "base64url");
        flipped[0] = flipped[0]! ^ 1;
        expect(() => unseal(`${iv}.${tag}.${flipped.toString("base64url")}`, "key-one")).toThrow();
        expect(() => unseal("nonsense", "key-one")).toThrow();
    });
});
