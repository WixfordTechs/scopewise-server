import type { AiConfigVersionDoc } from "@modules/ai/models/ai-config-version.model.js";
import type { AiGoldenCaseDoc } from "@modules/ai/models/ai-golden-case.model.js";

export interface AiEvaluationOutcome {
    /** Percent, 0–100. */
    readonly precision: number;
    readonly recall: number;
    /** One entry per case that was run. */
    readonly results: readonly { readonly number: number; readonly passed: boolean }[];
}

/**
 * The seam where a provider plugs in (M9-T08). The governance flow depends on this interface only, so adding a
 * provider later changes one binding and no rule: until then `configured` is false and a run is refused rather
 * than invented.
 */
export interface AiEvaluator {
    readonly configured: boolean;
    evaluate(
        config: Pick<AiConfigVersionDoc, "prompt" | "primary" | "fallback" | "routing">,
        cases: readonly AiGoldenCaseDoc[],
    ): Promise<AiEvaluationOutcome>;
}

export const unconfiguredEvaluator: AiEvaluator = {
    configured: false,
    evaluate: () => Promise.reject(new Error("No AI provider is configured.")),
};
