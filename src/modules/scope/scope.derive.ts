import { featureLabels, openQuestionText, questionById } from "@modules/scope/questions.js";

/**
 * Scope derivation (M9-T09), ported from the web engine's `deriveScope`.
 *
 * Pure: answers in, scope out. Every item carries the question that put it there, so an analyst reading
 * "Assumed — included as working assumption" can see what the customer actually answered. The four item states
 * are RQ-01's, and an unanswered-but-needed question becomes an **open question** rather than a silent assumption
 * nobody can find later.
 *
 * Feature names come from the **published library** when it has the key (so a staff rename reaches the scope);
 * otherwise the prototype's label is used and the item still carries the key, which is what makes the mismatch
 * visible instead of hidden.
 */

export const scope_item_statuses = ["confirmed", "assumed", "review", "excluded"] as const;
export type ScopeItemStatus = (typeof scope_item_statuses)[number];

export interface ScopeItem {
    readonly itemId: string;
    readonly featureKey: string | null;
    readonly name: string;
    readonly status: ScopeItemStatus;
    readonly questionId: string;
    readonly note: string | null;
    readonly mvp: boolean;
}

export interface ScopeFeature {
    readonly key: string;
    readonly mvp: boolean;
}

export interface ScopeOpenQuestion {
    readonly questionId: string;
    readonly text: string;
}

export interface DerivedScope {
    readonly items: readonly ScopeItem[];
    readonly features: readonly ScopeFeature[];
    readonly openQuestions: readonly ScopeOpenQuestion[];
}

export interface DeriveScopeInput {
    readonly answers: Readonly<Record<string, string>>;
    /** Names from the published library, keyed by feature key. */
    readonly names?: Readonly<Record<string, string>>;
}

const subQuestionOf: Readonly<Record<string, string>> = {
    market: "seller",
    saas: "team",
    booking: "staff",
};

export const deriveScope = (input: DeriveScopeInput): DerivedScope => {
    const { answers } = input;
    const names = input.names ?? {};
    const items: ScopeItem[] = [];
    const features: ScopeFeature[] = [];
    let sequence = 0;

    const nameOf = (key: string): string => names[key] ?? featureLabels[key] ?? key;

    const add = (item: {
        name: string;
        status: ScopeItemStatus;
        questionId: string;
        note?: string;
        feature?: string;
        mvp?: boolean;
    }): void => {
        sequence += 1;
        items.push({
            itemId: `s${sequence}`,
            featureKey: item.feature ?? null,
            name: item.name,
            status: item.status,
            questionId: item.questionId,
            note: item.note ?? null,
            mvp: Boolean(item.mvp),
        });
        if (item.feature) features.push({ key: item.feature, mvp: Boolean(item.mvp) });
    };

    const openQuestions: ScopeOpenQuestion[] = [];
    const open = (questionId: string, text?: string): void => {
        openQuestions.push({
            questionId,
            text: text ?? openQuestionText[questionId] ?? questionByIdKey(questionId),
        });
    };

    if (answers.type) {
        add({
            name: nameOf("base"),
            status: "confirmed",
            questionId: "type",
            feature: "base",
            mvp: true,
        });

        if (answers.type === "custom") {
            add({
                name: nameOf("custom"),
                status: "review",
                questionId: "type",
                note: "Not in the Feature Library · analyst review",
                feature: "custom",
                mvp: true,
            });
        } else if (["market", "saas", "booking"].includes(answers.type)) {
            add({
                name: nameOf(answers.type),
                status: "confirmed",
                questionId: "type",
                feature: answers.type,
                mvp: true,
            });
        }
    }

    const sub = answers.type ? subQuestionOf[answers.type] : undefined;
    if (sub && answers[sub]) {
        if (answers[sub] === "yes") {
            add({
                name: nameOf(sub),
                status: "confirmed",
                questionId: sub,
                feature: sub,
                mvp: true,
            });
        } else if (answers[sub] === "no") {
            add({ name: nameOf(sub), status: "excluded", questionId: sub });
        } else {
            add({
                name: nameOf(sub),
                status: "assumed",
                questionId: sub,
                note: "Included as working assumption",
                feature: sub,
                mvp: true,
            });
            open(sub);
        }
    }

    if (answers.platform) {
        if (answers.platform === "web") {
            add({ name: "Responsive web app", status: "confirmed", questionId: "platform" });
            add({ name: "Native mobile apps", status: "excluded", questionId: "platform" });
        } else if (answers.platform === "mobile") {
            add({ name: "Responsive web app", status: "confirmed", questionId: "platform" });
            add({
                name: nameOf("mobile"),
                status: "confirmed",
                questionId: "platform",
                note: "Not in MVP",
                feature: "mobile",
                mvp: false,
            });
        } else {
            add({
                name: "Responsive web app",
                status: "assumed",
                questionId: "platform",
                note: "Assumed for estimate",
            });
            add({
                name: "Native mobile apps",
                status: "excluded",
                questionId: "platform",
                note: "Deferred until you decide",
            });
            open("platform");
        }
    }

    if (answers.pay) {
        if (answers.pay === "yes") {
            add({
                name: nameOf("pay"),
                status: "confirmed",
                questionId: "pay",
                feature: "pay",
                mvp: true,
            });
        } else if (answers.pay === "no") {
            add({ name: nameOf("pay"), status: "excluded", questionId: "pay" });
        } else {
            add({
                name: nameOf("pay"),
                status: "assumed",
                questionId: "pay",
                note: "Included as working assumption",
                feature: "pay",
                mvp: true,
            });
            open("pay");
        }
    }

    if (answers.integ) {
        if (answers.integ === "none") {
            add({ name: "Third-party integrations", status: "excluded", questionId: "integ" });
        } else if (answers.integ === "known") {
            add({
                name: nameOf("integKnown"),
                status: "confirmed",
                questionId: "integ",
                note: "Post-MVP",
                feature: "integKnown",
                mvp: false,
            });
        } else {
            add({
                name: nameOf("integUnknown"),
                status: "assumed",
                questionId: "integ",
                note: "API details needed from you",
                feature: "integUnknown",
                mvp: false,
            });
            open("integ");
        }
    }

    if (answers.login) {
        if (answers.login === "email") {
            add({ name: "Email and password sign-in", status: "confirmed", questionId: "login" });
        } else if (answers.login === "social") {
            add({
                name: nameOf("social"),
                status: "confirmed",
                questionId: "login",
                note: "Post-MVP",
                feature: "social",
                mvp: false,
            });
        } else {
            add({
                name: nameOf("social"),
                status: "assumed",
                questionId: "login",
                note: "Included as working assumption",
                feature: "social",
                mvp: false,
            });
            open("login");
        }
    }

    if (answers.phase) {
        add({
            name: answers.phase === "mvp" ? "Launch plan: MVP first" : "Launch plan: full version",
            status: "confirmed",
            questionId: "phase",
        });
    }

    return { items, features, openQuestions };
};

/** The question title, used as the open-question text when no bespoke wording exists. */
function questionByIdKey(questionId: string): string {
    if (questionId === "seller" || questionId === "team" || questionId === "staff") {
        return questionById(questionId).title;
    }
    return questionId;
}
