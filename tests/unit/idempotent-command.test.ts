import { describe, expect, it } from "vitest";
import { BadRequestError } from "@shared/errors/app.error.js";
import {
    current_fingerprint_version,
    fingerprint_versions,
    replayable_header_names,
    retention_ms,
} from "@shared/idempotency/idempotency.executor.js";
import {
    booleanFlagQuery,
    default_max_response_bytes,
    hard_max_response_bytes,
    idempotentCommand,
} from "@shared/idempotency/idempotent-command.js";

const base = {
    operationId: "unit.op",
    retentionClass: "standard" as const,
    domainGuard: "unit test guard",
};
const noop = async () => ({ status: 200 });

describe("idempotentCommand descriptor validation (I1: every required op declares its guard)", () => {
    it("accepts a complete descriptor", () => {
        expect(() => idempotentCommand(base, noop)).not.toThrow();
    });
    it("rejects a missing/blank domainGuard", () => {
        expect(() => idempotentCommand({ ...base, domainGuard: "  " }, noop)).toThrow(
            /domainGuard is required/,
        );
    });
    it.each([0, -1, 1.5, hard_max_response_bytes + 1])(
        "rejects maxResponseBytes=%s",
        (maxResponseBytes) => {
            expect(() => idempotentCommand({ ...base, maxResponseBytes }, noop)).toThrow(
                /maxResponseBytes/,
            );
        },
    );
    it("accepts the documented bounds", () => {
        expect(() =>
            idempotentCommand({ ...base, maxResponseBytes: default_max_response_bytes }, noop),
        ).not.toThrow();
        expect(() =>
            idempotentCommand({ ...base, maxResponseBytes: hard_max_response_bytes }, noop),
        ).not.toThrow();
    });
    it("rejects an empty operationId and blank semantic query names", () => {
        expect(() => idempotentCommand({ ...base, operationId: " " }, noop)).toThrow(/operationId/);
        expect(() =>
            idempotentCommand({ ...base, semanticQuery: { " ": booleanFlagQuery } }, noop),
        ).toThrow(/semanticQuery/);
    });
});

describe("query canonicalization (I6)", () => {
    it("boolean flag: false is the same as absent; true is kept; anything else is a 400", () => {
        expect(booleanFlagQuery(undefined)).toBeUndefined();
        expect(booleanFlagQuery("false")).toBeUndefined();
        expect(booleanFlagQuery("true")).toBe("true");
        expect(() => booleanFlagQuery("maybe")).toThrow(BadRequestError);
        expect(() => booleanFlagQuery("TRUE")).toThrow(BadRequestError);
    });
});

describe("approved policy constants", () => {
    it("P3 provisional retention: standard 24 h, financial 72 h", () => {
        expect(retention_ms).toEqual({ standard: 86_400_000, financial: 259_200_000 });
    });
    it("only Location and Content-Type are replayable headers (never cookies or credentials)", () => {
        expect(replayable_header_names).toEqual(["location", "content-type"]);
    });
    it("fingerprint v1 is registered, canonical and key-order independent", () => {
        const f = fingerprint_versions[current_fingerprint_version]!;
        expect(f({ a: 1, b: { c: 2, d: 3 } })).toBe(f({ b: { d: 3, c: 2 }, a: 1 }));
        expect(f({ a: 1 })).not.toBe(f({ a: 2 }));
    });
});
