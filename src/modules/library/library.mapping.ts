import type { LibraryVersionFeature } from "@modules/library/models/library-version.model.js";

/**
 * Deterministic brief → Feature Library mapping (M9-T07, N-MAP-01).
 *
 * Built from the **published library only**: a feature's name, its staff-maintained aliases (English, Bangla,
 * Banglish) and its category. There is no hardcoded keyword table anywhere — to teach the mapper a new word, staff
 * add an alias and publish, and the next mapping (and its audit trail) cites that library version.
 *
 * The rule is deliberately simple enough to explain to the person reading the result: a term matches when its
 * words appear **in order and next to each other** in the text, after the text and the term are normalised the same
 * way. Nothing is guessed, stemmed or scored by a model, so the same text and library always give the same answer.
 *
 * - `strong`: a feature's **name** or an **alias** appears in the text;
 * - `weak`: only its **category** appears — a hint for an analyst, never a decision.
 */

export type MatchStrength = "strong" | "weak";
export type MatchVia = "name" | "alias" | "category";

export interface FeatureMatch {
    readonly key: string;
    readonly name: string;
    readonly strength: MatchStrength;
    readonly via: MatchVia;
    /** The term as the library spells it, so the screen can say "matched on …". */
    readonly term: string;
}

/**
 * Lower-case, fold compatibility forms, and split on anything that is not a letter, number or combining mark.
 * Combining marks are kept because Bangla vowel signs are marks: dropping them would change the word.
 */
export const tokenize = (value: string): string[] =>
    value
        .normalize("NFKC")
        .toLowerCase()
        .split(/[^\p{L}\p{N}\p{M}]+/u)
        .filter((token) => token.length > 0);

const occursIn = (haystack: readonly string[], needle: readonly string[]): boolean => {
    if (needle.length === 0 || needle.length > haystack.length) return false;
    for (let start = 0; start <= haystack.length - needle.length; start += 1) {
        if (needle.every((word, offset) => haystack[start + offset] === word)) return true;
    }
    return false;
};

const rank: Readonly<Record<MatchVia, number>> = { name: 0, alias: 1, category: 2 };

export const mapBriefToFeatures = (
    text: string,
    features: readonly LibraryVersionFeature[],
): FeatureMatch[] => {
    const words = tokenize(text);
    const found: FeatureMatch[] = [];

    for (const feature of features) {
        const candidates: { term: string; via: MatchVia }[] = [
            { term: feature.name, via: "name" },
            ...(feature.aliases ?? []).map((term) => ({ term, via: "alias" as const })),
            { term: feature.category, via: "category" },
        ];
        // The strongest way a feature matched wins; a feature is listed once.
        const best = candidates
            .filter((candidate) => occursIn(words, tokenize(candidate.term)))
            .sort((a, b) => rank[a.via] - rank[b.via])[0];
        if (!best) continue;
        found.push({
            key: feature.key,
            name: feature.name,
            strength: best.via === "category" ? "weak" : "strong",
            via: best.via,
            term: best.term,
        });
    }

    return found.sort(
        (a, b) =>
            Number(a.strength === "weak") - Number(b.strength === "weak") ||
            a.key.localeCompare(b.key),
    );
};
