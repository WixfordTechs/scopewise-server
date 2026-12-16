import { describe, expect, it } from "vitest";
import { mapBriefToFeatures, tokenize } from "@modules/library/library.mapping.js";
import type { LibraryVersionFeature } from "@modules/library/models/library-version.model.js";

/**
 * N-MAP-01: mapping reads only the published library. These cases pin the rule down: whole words in order, a
 * feature listed once with its strongest reason, Bangla and Banglish through aliases, and no match from a
 * fragment of a word.
 */

const feature = (
    overrides: Partial<LibraryVersionFeature> & Pick<LibraryVersionFeature, "key" | "name">,
): LibraryVersionFeature => ({
    category: "Core",
    subcategory: "General",
    specialization: null,
    hours: { optimistic: 1, mostLikely: 2, pessimistic: 3 },
    mvp: false,
    aliases: [],
    ...overrides,
});

const library: LibraryVersionFeature[] = [
    feature({
        key: "online-payment",
        name: "Online payment",
        category: "Finance",
        aliases: ["bkash", "পেমেন্ট", "taka pathano"],
    }),
    feature({ key: "invoice-export", name: "Invoice export", category: "Finance" }),
    feature({
        key: "sms-reminders",
        name: "SMS reminders",
        category: "Messaging",
        aliases: ["reminder sms"],
    }),
    feature({ key: "user-login", name: "Login", category: "Accounts" }),
];

describe("tokenize", () => {
    it("lower-cases, drops punctuation and keeps Bangla words whole", () => {
        expect(tokenize("Bkash, NAGAD & card!")).toEqual(["bkash", "nagad", "card"]);
        // Vowel signs are combining marks; splitting on them would cut the word apart.
        expect(tokenize("অনলাইন পেমেন্ট")).toEqual(["অনলাইন", "পেমেন্ট"]);
    });
});

describe("mapBriefToFeatures", () => {
    it("matches a feature by its name and says which words matched", () => {
        const [match] = mapBriefToFeatures("We need online payment for course fees.", library);
        expect(match).toMatchObject({
            key: "online-payment",
            strength: "strong",
            via: "name",
            term: "Online payment",
        });
    });

    it("matches on a Banglish alias and a Bangla alias", () => {
        const banglish = mapBriefToFeatures("amader bkash diye taka pathano lagbe", library);
        expect(banglish.map((m) => m.key)).toEqual(["online-payment"]);
        expect(banglish[0]?.via).toBe("alias");

        const bangla = mapBriefToFeatures("আমাদের পেমেন্ট দরকার", library);
        expect(bangla[0]).toMatchObject({ key: "online-payment", term: "পেমেন্ট" });
    });

    it("needs the words in order and side by side, and never matches inside a longer word", () => {
        expect(mapBriefToFeatures("payment online", library)).toEqual([]);
        expect(mapBriefToFeatures("loginfoo and relogin", library)).toEqual([]);
        expect(mapBriefToFeatures("ONLINE   PAYMENT", library)).toHaveLength(1);
    });

    it("lists a feature once, with its strongest reason", () => {
        // "Finance" is also the category, but the name is stronger.
        const matches = mapBriefToFeatures("online payment in finance", library);
        expect(matches.filter((m) => m.key === "online-payment")).toHaveLength(1);
        expect(matches.find((m) => m.key === "online-payment")?.via).toBe("name");
    });

    it("reports a category-only hit as weak, after the strong ones", () => {
        const matches = mapBriefToFeatures("something about finance and login", library);
        expect(matches.map((m) => [m.key, m.strength])).toEqual([
            ["user-login", "strong"],
            ["invoice-export", "weak"],
            ["online-payment", "weak"],
        ]);
    });

    it("is deterministic and tolerates versions published before aliases existed", () => {
        const legacy = [
            { ...feature({ key: "invoice-export", name: "Invoice export" }), aliases: undefined },
        ];
        const text = "please add invoice export";
        expect(mapBriefToFeatures(text, legacy)).toEqual(mapBriefToFeatures(text, legacy));
        expect(mapBriefToFeatures(text, legacy)).toHaveLength(1);
    });

    it("returns nothing for text with no library word", () => {
        expect(mapBriefToFeatures("a website about cats", library)).toEqual([]);
    });
});
