import { describe, expect, it } from "vitest";
import { EnvPrimitives } from "@config/env/primitives.js";

describe("EnvPrimitives", () => {
    describe("integer", () => {
        it("uses the fallback when the variable is absent or empty", () => {
            const schema = EnvPrimitives.integer(42);
            expect(schema.parse(undefined)).toBe(42);
            expect(schema.parse("")).toBe(42);
        });

        it("parses a decimal string", () => {
            expect(EnvPrimitives.integer(0).parse("123")).toBe(123);
            expect(EnvPrimitives.integer(0).parse(" 7 ")).toBe(7);
            expect(EnvPrimitives.integer(0).parse("-5")).toBe(-5);
        });

        it("rejects values that are not pure integers", () => {
            const schema = EnvPrimitives.integer(0);
            expect(() => schema.parse("12abc")).toThrow();
            expect(() => schema.parse("1.5")).toThrow();
            expect(() => schema.parse("1e3")).toThrow();
        });

        it("enforces bounds", () => {
            const schema = EnvPrimitives.integer(1, { min: 1, max: 10 });
            expect(() => schema.parse("0")).toThrow();
            expect(() => schema.parse("11")).toThrow();
            expect(schema.parse("10")).toBe(10);
        });
    });

    describe("port", () => {
        it("accepts valid ports and rejects out-of-range", () => {
            const schema = EnvPrimitives.port(5000);
            expect(schema.parse("8080")).toBe(8080);
            expect(() => schema.parse("0")).toThrow();
            expect(() => schema.parse("65536")).toThrow();
        });
    });

    describe("boolean", () => {
        const schema = EnvPrimitives.boolean(false);

        it.each([
            ["true", true],
            ["1", true],
            ["yes", true],
            ["ON", true],
            ["false", false],
            ["0", false],
            ["no", false],
            ["Off", false],
        ])("parses %s as %s", (input, expected) => {
            expect(schema.parse(input)).toBe(expected);
        });

        it("falls back when absent and rejects junk", () => {
            expect(EnvPrimitives.boolean(true).parse(undefined)).toBe(true);
            expect(() => schema.parse("maybe")).toThrow();
        });
    });

    describe("stringList", () => {
        it("splits, trims and de-duplicates", () => {
            const schema = EnvPrimitives.stringList();
            expect(schema.parse("a, b ,a,,c")).toEqual(["a", "b", "c"]);
        });

        it("returns the fallback when absent", () => {
            expect(EnvPrimitives.stringList(["x"]).parse(undefined)).toEqual(["x"]);
        });
    });

    describe("duration", () => {
        it.each([
            ["500", 500],
            ["500ms", 500],
            ["30s", 30_000],
            ["5m", 300_000],
            ["2h", 7_200_000],
        ])("parses %s as %i ms", (input, expected) => {
            expect(EnvPrimitives.duration(0).parse(input)).toBe(expected);
        });

        it("rejects negative and non-numeric values", () => {
            expect(() => EnvPrimitives.duration(0).parse("-5s")).toThrow();
            expect(() => EnvPrimitives.duration(0).parse("soon")).toThrow();
        });
    });
});
