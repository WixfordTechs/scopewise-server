import { beforeEach, describe, expect, it } from "vitest";
import { TestDataFactory } from "../helpers/factories.js";

describe("TestDataFactory", () => {
    beforeEach(() => {
        TestDataFactory.reset();
    });

    it("produces unique emails", () => {
        const a = TestDataFactory.email();
        const b = TestDataFactory.email();
        expect(a).not.toBe(b);
        expect(a).toMatch(/@example\.test$/);
    });

    it("builds a valid user payload with overrides applied", () => {
        const user = TestDataFactory.user({ email: "fixed@example.test" });

        expect(user.email).toBe("fixed@example.test");
        expect(user.password.length).toBeGreaterThan(12);
        expect(user.name).toContain("Test User");
    });

    it("resets its sequence", () => {
        expect(TestDataFactory.nextId()).toBe(1);
        TestDataFactory.reset();
        expect(TestDataFactory.nextId()).toBe(1);
    });

    it("creates valid ObjectIds", () => {
        expect(TestDataFactory.objectId().toHexString()).toHaveLength(24);
    });
});
