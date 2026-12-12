import { describe, expect, it } from "vitest";
import { hashEmail } from "@shared/audit/audit.service.js";

describe("hashEmail", () => {
    it("is stable, ignores case and spaces, and never contains the address", () => {
        const hash = hashEmail("Ada@Example.com");
        expect(hash).toBe(hashEmail("  ada@example.com "));
        expect(hash).toMatch(/^[0-9a-f]{64}$/);
        expect(hash).not.toContain("ada");
    });

    it("differs between addresses", () => {
        expect(hashEmail("a@example.com")).not.toBe(hashEmail("b@example.com"));
    });
});
