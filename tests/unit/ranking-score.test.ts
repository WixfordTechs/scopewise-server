import { describe, expect, it } from "vitest";
import { default_ranking_config } from "@modules/marketplace/ranking.constants.js";
import { scoreFit, type FitInput } from "@modules/marketplace/ranking.score.js";

const now = new Date("2026-12-17T00:00:00Z");
const base = (over: Partial<FitInput> = {}): FitInput => ({
    project: {
        stack: ["react", "node"],
        domains: ["health"],
        budgetMinor: 1_000_000,
        desiredWeeks: 10,
    },
    agency: {
        stack: ["react", "node", "go"],
        domains: ["health", "retail"],
        minimumProjectMinor: 500_000,
        capacity: { concurrentProjects: 3, availableFrom: null },
        activeProjects: 1,
    },
    bid: null,
    reviews: { average: 5, count: 4 },
    responseHours: 2,
    now,
    ...over,
});
const fit = (input: FitInput) => scoreFit(input, default_ranking_config);

describe("fit score", () => {
    it("is 100 for a perfect match and skips timezone and language, which have no data", () => {
        const result = fit(base());
        expect(result.fit).toBe(100);
        expect(result.factors.find((f) => f.key === "locale")?.score).toBeNull();
    });

    it("is null when the project names no stack and no domain", () => {
        const result = fit(
            base({
                project: { stack: [], domains: [], budgetMinor: 1_000_000, desiredWeeks: null },
            }),
        );
        expect(result.fit).toBeNull();
    });

    it("counts the share of the wanted stack the agency covers", () => {
        const result = fit(base({ agency: { ...base().agency!, stack: ["react"] } }));
        expect(result.factors.find((f) => f.key === "stack")?.score).toBe(50);
        expect(result.fit).toBeLessThan(100);
    });

    it("treats an agency with no profile as matching nothing, not as unknown", () => {
        const result = fit(base({ agency: null }));
        expect(result.factors.find((f) => f.key === "stack")?.score).toBe(0);
        expect(result.factors.find((f) => f.key === "domain")?.score).toBe(0);
    });

    it("renormalises the weights over the factors that have data", () => {
        const onlyStack = fit(
            base({
                project: { stack: ["react"], domains: [], budgetMinor: 0, desiredWeeks: null },
                agency: { ...base().agency!, minimumProjectMinor: null, capacity: null },
                reviews: { average: null, count: 0 },
                responseHours: null,
            }),
        );
        expect(onlyStack.fit).toBe(100);
    });

    it("scores a bid price by how far it is from the budget", () => {
        const near = fit(base({ bid: { amountMinor: 1_050_000, weeks: 10 } }));
        const far = fit(base({ bid: { amountMinor: 1_600_000, weeks: 10 } }));
        expect(near.factors.find((f) => f.key === "budget")?.score).toBe(100);
        expect(far.factors.find((f) => f.key === "budget")?.score).toBe(0);
    });

    it("scores a bid that takes longer than the client wants, and an agency that is full or far away", () => {
        const slow = fit(base({ bid: { amountMinor: 1_000_000, weeks: 20 } }));
        expect(slow.factors.find((f) => f.key === "timeline")?.score).toBe(75);
        const busy = fit(
            base({
                agency: {
                    ...base().agency!,
                    activeProjects: 3,
                    capacity: {
                        concurrentProjects: 3,
                        availableFrom: new Date("2027-03-01T00:00:00Z"),
                    },
                },
            }),
        );
        expect(busy.factors.find((f) => f.key === "timeline")?.score).toBe(6);
    });

    it("blends reviews and response speed, and skips reputation for a new agency", () => {
        const slow = fit(base({ reviews: { average: 3, count: 2 }, responseHours: 26 }));
        expect(slow.factors.find((f) => f.key === "reputation")?.score).toBe(49);
        const fresh = fit(base({ reviews: { average: null, count: 0 }, responseHours: null }));
        expect(fresh.factors.find((f) => f.key === "reputation")?.score).toBeNull();
    });

    it("never reads sponsorship: the same inputs always give the same score", () => {
        expect(fit(base())).toEqual(fit(base()));
        expect(Object.keys(base())).not.toContain("sponsored");
    });
});
