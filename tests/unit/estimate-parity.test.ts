import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import {
    computeEstimate,
    confidenceOf,
    type EstimateCatalog,
} from "@modules/estimate/estimate.engine.js";

/**
 * Parity with the web engine (M9-T05).
 *
 * `tests/fixtures/estimate-parity.json` was produced by running the shipped web engine
 * (`scopewise-web/src/features/quick-estimate/lib/estimate-engine.ts`) over five answer sets, and the same file
 * is pinned by a web test. So both engines are held to the same numbers: if either drifts, one of the two suites
 * fails instead of the server quietly quoting different hours than the screen.
 *
 * The catalog is the prototype's feature table, because the web engine's numbers come from it — the server's own
 * features live in the published library and are supplied by the service.
 */

interface Vector {
    readonly name: string;
    readonly answers: Record<string, string>;
    readonly featureKeys: string[];
    readonly mvpKeys: string[];
    readonly openQuestions: number;
    readonly risk: number;
    readonly confidence: { score: number; level: "high" | "med" | "low" };
    readonly full: { expectedHours: number; lowHours: number; highHours: number };
    readonly mvp: { expectedHours: number; lowHours: number; highHours: number };
    readonly roles: { name: string; hours: number }[];
    readonly drivers: { name: string; hours: number }[];
    readonly timelineWeeks: [number, number];
}

const vectors = JSON.parse(
    readFileSync(resolve(process.cwd(), "tests/fixtures/estimate-parity.json"), "utf8"),
) as Vector[];

/** The prototype feature table the web engine uses (hours per feature). */
const prototypeCatalog: EstimateCatalog = {
    base: {
        key: "base",
        name: "Accounts, admin panel & setup",
        optimistic: 60,
        likely: 90,
        pessimistic: 140,
    },
    market: {
        key: "market",
        name: "Listings, search & orders",
        optimistic: 120,
        likely: 170,
        pessimistic: 260,
    },
    saas: {
        key: "saas",
        name: "Workspaces, dashboard & reports",
        optimistic: 110,
        likely: 160,
        pessimistic: 240,
    },
    booking: {
        key: "booking",
        name: "Calendar, slots & reminders",
        optimistic: 100,
        likely: 145,
        pessimistic: 220,
    },
    custom: {
        key: "custom",
        name: "Custom core module",
        optimistic: 120,
        likely: 200,
        pessimistic: 340,
    },
    seller: {
        key: "seller",
        name: "Seller dashboard",
        optimistic: 50,
        likely: 75,
        pessimistic: 120,
    },
    team: {
        key: "team",
        name: "Team roles & invites",
        optimistic: 35,
        likely: 55,
        pessimistic: 90,
    },
    staff: {
        key: "staff",
        name: "Staff schedule management",
        optimistic: 35,
        likely: 55,
        pessimistic: 90,
    },
    mobile: {
        key: "mobile",
        name: "iOS & Android apps",
        optimistic: 140,
        likely: 210,
        pessimistic: 340,
    },
    pay: { key: "pay", name: "Online payments", optimistic: 30, likely: 45, pessimistic: 80 },
    integKnown: {
        key: "integKnown",
        name: "Third-party integration",
        optimistic: 25,
        likely: 40,
        pessimistic: 70,
    },
    integUnknown: {
        key: "integUnknown",
        name: "Integration, API unknown",
        optimistic: 40,
        likely: 75,
        pessimistic: 150,
    },
    social: {
        key: "social",
        name: "Google / Apple sign-in",
        optimistic: 12,
        likely: 18,
        pessimistic: 30,
    },
};

describe("estimation engine parity with the web engine (M9-T05)", () => {
    it.each(vectors.map((vector) => [vector.name, vector] as const))(
        "%s matches the web engine",
        (_name, vector) => {
            const result = computeEstimate({
                catalog: prototypeCatalog,
                featureKeys: vector.featureKeys,
                mvpKeys: vector.mvpKeys,
                openQuestions: vector.openQuestions,
                integ: vector.answers.integ,
                answers: vector.answers,
            });

            expect(result.risk).toBeCloseTo(vector.risk, 12);
            expect(result.full.expectedHours).toBeCloseTo(vector.full.expectedHours, 10);
            expect(result.full.lowHours).toBeCloseTo(vector.full.lowHours, 10);
            expect(result.full.highHours).toBeCloseTo(vector.full.highHours, 10);
            expect(result.mvp.expectedHours).toBeCloseTo(vector.mvp.expectedHours, 10);
            expect(result.mvp.lowHours).toBeCloseTo(vector.mvp.lowHours, 10);
            expect(result.mvp.highHours).toBeCloseTo(vector.mvp.highHours, 10);
            expect(result.timelineWeeks).toEqual(vector.timelineWeeks);

            expect(result.roles.map((role) => role.name)).toEqual(
                vector.roles.map((role) => role.name),
            );
            for (const [index, role] of result.roles.entries()) {
                expect(role.hours).toBeCloseTo(vector.roles[index]?.hours ?? -1, 9);
            }
            expect(result.drivers.map((driver) => driver.name)).toEqual(
                vector.drivers.map((driver) => driver.name),
            );
            expect(result.confidence.score).toBe(vector.confidence.score);
            expect(result.confidence.level).toBe(vector.confidence.level);
        },
    );
});

describe("confidence gating (N-AI-01, approved 2026-12-14)", () => {
    it("shows a range at 75+, and routes 50–74 to an analyst", () => {
        expect(confidenceOf({ type: "market", pay: "yes", integ: "known" })).toMatchObject({
            level: "high",
            gate: "range",
        });

        const middle = confidenceOf({
            type: "saas",
            team: "ns",
            pay: "yes",
            integ: "unknown",
            login: "ns",
        });
        expect(middle.score).toBe(68);
        expect(middle.level).toBe("med");
        expect(middle.gate).toBe("analyst");
    });

    it("cannot reach the below-50 band with the prototype's deductions — a finding, not a bug", () => {
        // The prototype deducts at most 42 points (one of seller/team/staff at 12, pay 12, login 12, unknown API
        // 6), so the lowest reachable score is 58. N-AI-01's "below 50 shows no number" rule therefore never fires
        // today. The gate stays implemented because the rule is approved; the deduction table is N-EST-02.
        const worst = confidenceOf({
            type: "saas",
            team: "ns",
            pay: "ns",
            integ: "unknown",
            login: "ns",
        });
        expect(worst.score).toBe(58);
        expect(worst.level).toBe("med");
        expect(worst.gate).toBe("analyst");
    });

    it("sends a custom project to an analyst even when the score is high", () => {
        const custom = confidenceOf({ type: "custom", integ: "known" });
        expect(custom.score).toBeGreaterThanOrEqual(75);
        expect(custom.level).toBe("med");
        expect(custom.gate).toBe("analyst");
        expect(custom.reason).toMatch(/custom project/i);
    });
});
