import { createHash } from "node:crypto";
import { toMajorString } from "@shared/money/money.js";
import type { SupportedCurrency } from "@shared/money/currency.js";

/** The marketplace is BDT-only at launch (X-FIN-04); this is the one place the delivery module names a currency. */
export const agreement_currency: SupportedCurrency = "BDT";

export interface AgreementMilestoneLine {
    readonly number: number;
    readonly scope: string;
    readonly amountMinor: number;
}

/**
 * Everything an agreement version states (D7). The text is generated from this and the checksum is taken over it,
 * so a stored version can always be shown to be the one the parties accepted.
 */
export interface AgreementContent {
    readonly project: string;
    readonly client: string;
    readonly agency: string;
    readonly scopeVersion: number;
    readonly amountMinor: number;
    readonly milestones: readonly AgreementMilestoneLine[];
    /** The published terms-of-service version this agreement points at; null while none is published (R9). */
    readonly termsVersion: number | null;
}

/**
 * The checksum of a version's content. `generatedAt` is left out on purpose: it is metadata about the stored copy,
 * not a term either party agreed to, so the same agreement regenerated on another day keeps the same checksum.
 */
export const agreementChecksum = (content: AgreementContent): string => {
    const canonical = {
        project: content.project,
        client: content.client,
        agency: content.agency,
        scopeVersion: content.scopeVersion,
        amountMinor: content.amountMinor,
        milestones: content.milestones.map((line) => [line.number, line.scope, line.amountMinor]),
        termsVersion: content.termsVersion,
    };
    return createHash("sha256").update(JSON.stringify(canonical)).digest("hex");
};

/** Exact major-unit amount with the currency code, never a float and never a locale grouping. */
const money = (amountMinor: number): string =>
    `${toMajorString({ amount_minor: amountMinor, currency: agreement_currency })} ${agreement_currency}`;

const termsLines = (termsVersion: number | null): string[] =>
    termsVersion === null
        ? [
              "  The platform's terms of service are not published yet. This agreement states the delivery rules",
              "  the two parties accept and no legal terms; it is a working copy for development.",
          ]
        : [
              `  Version ${termsVersion} of the platform's terms of service applies, as published on the platform.`,
              "  A change to the scope creates a new version of this agreement, which both parties accept again.",
          ];

/** The agreement as the two parties read it. Plain text: it is what the acceptances are recorded against. */
export const renderAgreement = (
    content: AgreementContent,
    version: number,
    generatedAt: string,
): string =>
    [
        `ScopeWise service agreement — version ${version}`,
        `Generated ${generatedAt}`,
        "",
        "Parties",
        `  Client: ${content.client}`,
        `  Agency: ${content.agency}`,
        `  Project: ${content.project}`,
        "",
        `Agreed scope (scope version ${content.scopeVersion})`,
        "  The agency delivers the project as the accepted plan describes it. The milestones below are the scope",
        "  both parties agree to; anything beyond them needs a change request the other party approves.",
        "",
        "Milestones and price",
        ...content.milestones.map(
            (line) => `  ${line.number}. ${line.scope} — ${money(line.amountMinor)}`,
        ),
        `  Total: ${money(content.amountMinor)}`,
        "  ScopeWise holds each milestone's money and releases it to the agency when the client approves that",
        "  milestone. The platform's fee rules apply to each release.",
        "",
        "Delivery rules the parties accept",
        "  - The client may send a submitted milestone back for changes twice in that milestone's life. A third",
        "    request needs a priced change request that the other party approves.",
        "  - If the client does not answer within 14 days of a submission, that milestone is approved",
        "    automatically. ScopeWise reminds the client on day 7 and day 13.",
        "  - The due weeks in the accepted plan are a plan, not a deadline: no date passing approves, cancels or",
        "    releases anything by itself.",
        "  - Either party may cancel the project. Milestones that were approved stay as they are; a milestone that",
        "    is still running goes to a ScopeWise dispute and staff decide how its money is split.",
        "  - A dispute freezes its milestone, including the 14-day timer, until staff decide.",
        "",
        "Acceptance",
        "  Each party accepts this agreement by clicking. The record keeps the party, the time, the address the",
        "  click came from and this version number. Both parties accepting the same version is what allows the",
        "  agreement to be locked, and payment steps stay switched off until it is locked.",
        "",
        "Terms of service",
        ...termsLines(content.termsVersion),
        "",
    ].join("\n");
