/**
 * Server-side contact-information filter (X-MSG-01 approved 2026-12-14; mechanics N-PROF-01 Q5,
 * approved 2026-12-15).
 *
 * The published promise is that no email, phone or handle reaches another party **before approval**,
 * in messages, files, profiles or bids, and that the server enforces it. Two approved details shape
 * this file:
 *
 * 1. **Approval is per relationship**, not per account. Approving a client's bid opens contact between
 *    that client and that agency only. So the filter is a pure function of the text and a caller-supplied
 *    flag — it never decides who is allowed to see what.
 * 2. **Block, do not mask.** A silent mask deletes what the user typed and hides the rule from them, so
 *    the save fails with a field error naming the field instead.
 *
 * The patterns are deliberately conservative: they look for unmistakable contact data (an address, a
 * phone-number shape, a known messenger/social link, an @handle) rather than guessing. Numbers that are
 * part of normal text (years, prices, hours, versions) must not trip it.
 */

export interface ContactFinding {
    /** The value that must not be published. */
    readonly value: string;
    /** What kind of contact data it is, for a human-readable error. */
    readonly kind: "email" | "phone" | "handle" | "link";
}

const emailPattern = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/gi;

/** Digits with optional separators, 8+ of them: phone-shaped, unlike "2026" or "1500". */
const phonePattern = /(?:\+?\d[\s().-]?){8,}\d/g;

/** Known ways people hand over an off-platform channel. */
const linkPattern =
    /(?:https?:\/\/|www\.)[^\s]+|(?:wa\.me|t\.me|m\.me|telegram\.me|instagram\.com|facebook\.com|fb\.com|linkedin\.com|x\.com|twitter\.com|discord\.gg|skype\.com|calendly\.com)\/[^\s]+/gi;

/**
 * A bare @handle, but not an "@" inside an address (that is already caught as an email) and not a
 * stray "@" in prose. Requires 3+ characters after the at-sign, as every real handle does.
 */
const handlePattern = /(?<![a-z0-9._%+-])@[a-z0-9_][a-z0-9_.]{2,}/gi;

const normalise = (value: string): string => value.replace(/\s+/g, " ").trim();

/**
 * Every contact finding in one piece of text.
 *
 * Returns findings rather than a boolean so the API can tell the person *why* the save failed without
 * echoing the value back into an error message.
 */
export const findContactInfo = (text: string): readonly ContactFinding[] => {
    const findings: ContactFinding[] = [];
    const push = (match: RegExpMatchArray | null, kind: ContactFinding["kind"]): void => {
        for (const value of match ?? []) findings.push({ value: normalise(value), kind });
    };

    push(text.match(emailPattern), "email");
    push(text.match(linkPattern), "link");
    push(text.match(handlePattern), "handle");
    push(text.match(phonePattern), "phone");

    return findings;
};

/** True when the text may be published without an approved relationship. */
export const isContactFree = (text: string): boolean => findContactInfo(text).length === 0;
