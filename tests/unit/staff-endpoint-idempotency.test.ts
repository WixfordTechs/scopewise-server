import { describe, expect, it } from "vitest";
import {
    staff_endpoints,
    type IdempotencyScope,
    type StaffEndpoint,
} from "@modules/staff-auth/staff-auth.endpoints.js";

/**
 * Part H I1/I2 (approved 2026-12-14): every non-GET route declares whether it
 * needs an idempotency key, and a required scope carries a domain guard.
 *
 * The type system enforces this for TypeScript callers. This test enforces it at
 * runtime as well, so a cast, a `satisfies`-free array or a future registry loaded
 * from data cannot quietly bypass the rule.
 */
const mutations = staff_endpoints.filter((endpoint) => endpoint.method !== "get");

const scopeOf = (endpoint: StaffEndpoint): IdempotencyScope | undefined =>
    endpoint.method === "get" ? undefined : endpoint.idempotency;

const label = (endpoint: StaffEndpoint): string =>
    `${endpoint.method.toUpperCase()} ${endpoint.path}`;

describe("staff endpoint idempotency scope (Part H I1–I2)", () => {
    it("the registry has mutating routes to check", () => {
        expect(mutations.length).toBeGreaterThan(0);
    });

    it("every non-GET endpoint declares a scope", () => {
        for (const endpoint of mutations) {
            expect(
                scopeOf(endpoint),
                `${label(endpoint)} declares no idempotency scope`,
            ).toBeDefined();
        }
    });

    it("a 'none' scope explains the repeat behaviour in a real sentence", () => {
        for (const endpoint of mutations) {
            const scope = scopeOf(endpoint);
            if (scope?.kind !== "none") continue;
            expect(
                scope.reason.trim().length,
                `${label(endpoint)} reason is too short`,
            ).toBeGreaterThan(30);
        }
    });

    it("a 'required' scope names the domain guard that makes the key mandatory", () => {
        for (const endpoint of mutations) {
            const scope = scopeOf(endpoint);
            if (scope?.kind !== "required") continue;
            expect(
                scope.domainGuard.trim().length,
                `${label(endpoint)} guard is empty`,
            ).toBeGreaterThan(2);
        }
    });

    it("no GET endpoint pretends to be a command", () => {
        for (const endpoint of staff_endpoints) {
            if (endpoint.method !== "get") continue;
            expect(endpoint).not.toHaveProperty("idempotency");
        }
    });

    it("no scope kind other than none/required is accepted", () => {
        for (const endpoint of mutations) {
            const scope = scopeOf(endpoint);
            expect(["none", "required"], `${label(endpoint)} has an unknown scope`).toContain(
                scope?.kind,
            );
        }
    });
});
