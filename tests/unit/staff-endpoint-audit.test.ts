import { describe, expect, it } from "vitest";
import {
    staff_endpoints,
    type AuditScope,
    type StaffEndpoint,
} from "@modules/staff-auth/staff-auth.endpoints.js";
import { audit_event_metadata } from "@shared/audit/audit.events.js";

/**
 * AUDIT-01 (approved) requires authentication, permission and Review Queue
 * mutations to be audited. M4-T08 asks for proof that every privileged mutation is
 * permission-checked *and* audited, but its existing DB cases are hand-written, so a
 * new route could ship with no audit event and no test would notice.
 *
 * These checks close that hole at the registry: a mutating route must declare its
 * audit events, and a permission-gated mutation may not declare "none".
 */
const mutations = staff_endpoints.filter((endpoint) => endpoint.method !== "get");

const auditOf = (endpoint: StaffEndpoint): AuditScope | undefined =>
    endpoint.method === "get" ? undefined : endpoint.audit;

const label = (endpoint: StaffEndpoint): string =>
    `${endpoint.method.toUpperCase()} ${endpoint.path}`;

const registered = new Set(Object.keys(audit_event_metadata));

describe("staff endpoint audit scope (AUDIT-01, M4-T08)", () => {
    it("every non-GET endpoint declares an audit scope", () => {
        for (const endpoint of mutations) {
            expect(auditOf(endpoint), `${label(endpoint)} declares no audit scope`).toBeDefined();
        }
    });

    it("a permission-gated mutation always writes at least one audit event", () => {
        const privileged = mutations.filter((endpoint) => endpoint.access.kind === "permission");
        expect(privileged.length).toBeGreaterThan(0);

        for (const endpoint of privileged) {
            const scope = auditOf(endpoint);
            expect(
                scope?.kind,
                `${label(endpoint)} is privileged but declares no audit event`,
            ).toBe("events");
            if (scope?.kind === "events") {
                expect(
                    scope.events.length,
                    `${label(endpoint)} declares an empty event list`,
                ).toBeGreaterThan(0);
            }
        }
    });

    it("every declared event is in the registered allow-list", () => {
        for (const endpoint of mutations) {
            const scope = auditOf(endpoint);
            if (scope?.kind !== "events") continue;
            for (const event of scope.events) {
                expect(registered, `${label(endpoint)} declares unregistered ${event}`).toContain(
                    event,
                );
            }
        }
    });

    it("a declared event list has no duplicates", () => {
        for (const endpoint of mutations) {
            const scope = auditOf(endpoint);
            if (scope?.kind !== "events") continue;
            expect(new Set(scope.events).size, `${label(endpoint)} repeats an event`).toBe(
                scope.events.length,
            );
        }
    });

    it("a 'none' audit scope explains why in a real sentence", () => {
        for (const endpoint of mutations) {
            const scope = auditOf(endpoint);
            if (scope?.kind !== "none") continue;
            expect(
                scope.reason.trim().length,
                `${label(endpoint)} audit reason is too short`,
            ).toBeGreaterThan(30);
        }
    });

    it("every registered staff security event is declared by some route or a documented job", () => {
        const declared = new Set(
            mutations.flatMap((endpoint) => {
                const scope = auditOf(endpoint);
                return scope?.kind === "events" ? [...scope.events] : [];
            }),
        );

        // Written by the invitation sweep job, not by a request (M3-T16).
        const backgroundOnly = new Set(["staff.invite_expired"]);

        const routeDriven = Object.keys(audit_event_metadata).filter(
            (event) => event.startsWith("staff.") && !backgroundOnly.has(event),
        );
        expect(routeDriven.length).toBeGreaterThan(0);

        for (const event of routeDriven) {
            expect(declared, `${event} is registered but no route declares it`).toContain(event);
        }
    });

    it("no GET endpoint pretends to write an audit event", () => {
        for (const endpoint of staff_endpoints) {
            if (endpoint.method !== "get") continue;
            expect(endpoint).not.toHaveProperty("audit");
        }
    });
});
