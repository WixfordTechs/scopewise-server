import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { deriveScope } from "@modules/scope/scope.derive.js";

/**
 * Scope derivation parity with the web engine (M9-T09).
 *
 * The same fixture the estimation engine uses (`tests/fixtures/estimate-parity.json`) was produced from the web
 * engine's `deriveScope`, so the server's port is held to the web's feature set, MVP set and open-question count
 * for five answer sets. If either side drifts, one suite fails instead of a customer seeing one scope and an
 * analyst reading another.
 */

interface Vector {
    readonly name: string;
    readonly answers: Record<string, string>;
    readonly featureKeys: string[];
    readonly mvpKeys: string[];
    readonly openQuestions: number;
}

const vectors = JSON.parse(
    readFileSync(resolve(process.cwd(), "tests/fixtures/estimate-parity.json"), "utf8"),
) as Vector[];

describe("scope derivation parity with the web engine (M9-T09)", () => {
    it.each(vectors.map((vector) => [vector.name, vector] as const))(
        "%s derives the same feature set",
        (_name, vector) => {
            const scope = deriveScope({ answers: vector.answers });

            expect(scope.features.map((feature) => feature.key)).toEqual(vector.featureKeys);
            expect(
                scope.features.filter((feature) => feature.mvp).map((feature) => feature.key),
            ).toEqual(vector.mvpKeys);
            expect(scope.openQuestions).toHaveLength(vector.openQuestions);
        },
    );

    it("keeps every item traceable to the question that produced it", () => {
        const scope = deriveScope({
            answers: { type: "booking", staff: "ns", platform: "mobile", phase: "mvp" },
        });
        for (const item of scope.items) {
            expect(item.questionId).toBeTruthy();
            expect(item.itemId).toMatch(/^s\d+$/);
        }
        expect(new Set(scope.items.map((item) => item.itemId)).size).toBe(scope.items.length);
    });
});
