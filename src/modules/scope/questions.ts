/**
 * The discovery question catalog (M9-T09), ported from the web engine's `QUESTIONS`.
 *
 * The server validates answers against this catalog and derives scope from the same rules the web app uses, so
 * the questions a customer saw and the scope a staff analyst reads cannot come from different definitions.
 *
 * Visibility is part of the catalog: `seller` is only asked for a marketplace, `team` only for SaaS and `staff`
 * only for booking — the same three rules the estimation engine had to port for parity (M9-T05).
 */

export const question_ids = [
    "type",
    "seller",
    "team",
    "staff",
    "platform",
    "pay",
    "integ",
    "login",
    "phase",
] as const;
export type QuestionId = (typeof question_ids)[number];

export interface QuestionDefinition {
    readonly id: QuestionId;
    readonly title: string;
    readonly options: readonly string[];
    /** The `type` answer that makes this question visible, when it depends on one. */
    readonly when?: string;
}

const yesNoUnsure = ["yes", "no", "ns"] as const;

export const questions: readonly QuestionDefinition[] = [
    {
        id: "type",
        title: "What are you building?",
        options: ["market", "saas", "booking", "custom"],
    },
    {
        id: "seller",
        title: "Will sellers manage their own products?",
        options: yesNoUnsure,
        when: "market",
    },
    {
        id: "team",
        title: "Will customers invite teammates?",
        options: yesNoUnsure,
        when: "saas",
    },
    {
        id: "staff",
        title: "Do staff manage their own schedules?",
        options: yesNoUnsure,
        when: "booking",
    },
    { id: "platform", title: "Which platforms launch first?", options: ["web", "mobile", "later"] },
    { id: "pay", title: "Do users pay inside the product?", options: yesNoUnsure },
    {
        id: "integ",
        title: "Does it connect to other systems?",
        options: ["none", "known", "unknown"],
    },
    { id: "login", title: "How will people sign in?", options: ["email", "social", "ns"] },
    { id: "phase", title: "What should launch first?", options: ["mvp", "full"] },
];

export const questionById = (id: QuestionId): QuestionDefinition => {
    const found = questions.find((question) => question.id === id);
    if (!found) throw new Error(`Unknown question "${id}"`);
    return found;
};

export const isQuestionId = (value: string): value is QuestionId =>
    (question_ids as readonly string[]).includes(value);

/** The questions a customer should be shown for the answers they have given so far. */
export const visibleQuestions = (
    answers: Readonly<Record<string, string>>,
): readonly QuestionDefinition[] =>
    questions.filter((question) => question.when === undefined || answers.type === question.when);

/** Open-question wording for the answers that leave something undecided. */
export const openQuestionText: Readonly<Record<string, string>> = {
    platform: "Which platforms launch first?",
    pay: "Do users pay inside the product?",
    integ: "Which system, and is its API documented?",
    login: "How will people sign in?",
};

/** Human names for the prototype feature keys, used only when the published library has no row yet. */
export const featureLabels: Readonly<Record<string, string>> = {
    base: "Accounts, admin panel & setup",
    market: "Listings, search & orders",
    saas: "Workspaces, dashboard & reports",
    booking: "Calendar, slots & reminders",
    custom: "Custom core module",
    seller: "Seller dashboard",
    team: "Team roles & invites",
    staff: "Staff schedule management",
    mobile: "iOS & Android apps",
    pay: "Online payments",
    integKnown: "Third-party integration",
    integUnknown: "Integration, API unknown",
    social: "Google / Apple sign-in",
};
