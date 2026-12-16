/**
 * AI governance constants (M9-T14; N-AI-01, N-AI-02, N-AI-03; X-AI-01, X-AI-02).
 *
 * Nothing here selects a provider or a price. The approved model is "propose → test → make live", with
 * immutable versions and a cost budget that switches AI off when it is spent; the deterministic estimate engine
 * (M9-T05) keeps working either way.
 */

/** The tasks a configuration routes to a model. Every proposal must route all of them, exactly once. */
export const ai_tasks = [
    "brief_analysis",
    "question_suggestions",
    "scope_srs_writing",
    "bangla_briefs",
] as const;
export type AiTask = (typeof ai_tasks)[number];

export const ai_task_labels: Readonly<Record<AiTask, string>> = {
    brief_analysis: "Brief analysis",
    question_suggestions: "Smart question suggestions",
    scope_srs_writing: "Scope Pack & SRS writing",
    bangla_briefs: "Bangla briefs",
};

/**
 * N-AI-03 (owner, 2026-12-16): a proposal goes live only after a recorded golden-set run of that exact version
 * scored at least this on both measures. A code constant on purpose: a threshold an admin can edit is not a gate.
 */
export const ai_live_gate = { precision: 85, recall: 85 } as const;

/** A prompt version id such as `p-13`, and a model name as the provider spells it. Identifiers, not free text. */
export const ai_prompt_pattern = /^[a-z0-9][a-z0-9._-]{0,63}$/;
export const ai_model_length = { min: 1, max: 80 };

/** Budget guards against a typo, not policy. 0 means "AI is off". */
export const ai_daily_token_budget_max = 1_000_000_000;
export const ai_per_call_token_cap_max = 200_000;

export const ai_golden_title_length = { min: 1, max: 120 };
export const ai_golden_brief_length = { min: 20, max: 4000 };
export const ai_golden_features_max = 40;
export const ai_golden_feature_pattern = /^[a-z0-9][a-z0-9-]{0,63}$/;
export const ai_golden_page_max = 200;
export const ai_golden_page_size = 100;

export const ai_evaluations_shown = 20;
export const ai_usage_window_days = 14;
