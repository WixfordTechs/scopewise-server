import { ai_live_gate } from "@modules/ai/ai.constants.js";
import type { AiEvaluationOutcome, AiEvaluator } from "@modules/ai/ai-evaluator.js";
import { AiProviderError, type AiProvider } from "@modules/ai/ai-provider.js";
import type { AiConfigVersionDoc } from "@modules/ai/models/ai-config-version.model.js";
import type { AiGoldenCaseDoc } from "@modules/ai/models/ai-golden-case.model.js";

export interface LibraryEntry {
    readonly key: string;
    readonly name: string;
}

export interface UsageSink {
    record(entry: {
        configVersion: number | null;
        promptTokens: number;
        completionTokens: number;
        ok: boolean;
    }): Promise<void>;
}

const system = (library: readonly LibraryEntry[], instruction: string): string =>
    [
        "You map a software project brief to features from a fixed library.",
        'Reply with a JSON object {"features": ["key", ...]} and nothing else.',
        "Use only keys from the library below. Include a feature only if the brief clearly needs it.",
        instruction,
        "Library (key: name):",
        ...library.map((entry) => `${entry.key}: ${entry.name}`),
    ].join("\n");

/** Pulls the `features` array out of a reply, tolerating a code fence; anything else is an empty answer. */
export const parseFeatures = (text: string, allowed: ReadonlySet<string>): string[] => {
    const cleaned = text.replace(/^```(?:json)?\s*|\s*```$/g, "").trim();
    try {
        const parsed = JSON.parse(cleaned) as { features?: unknown };
        if (!Array.isArray(parsed.features)) return [];
        return [
            ...new Set(parsed.features.filter((k): k is string => typeof k === "string")),
        ].filter((key) => allowed.has(key));
    } catch {
        return [];
    }
};

/** Per-case F1 on feature keys. A case passes at the approved live gate (N-AI-03), so no new threshold exists. */
export const scoreCase = (expected: readonly string[], found: readonly string[]) => {
    const want = new Set(expected);
    const hits = found.filter((key) => want.has(key)).length;
    const precision = found.length === 0 ? 0 : hits / found.length;
    const recall = want.size === 0 ? 1 : hits / want.size;
    const f1 = precision + recall === 0 ? 0 : (2 * precision * recall) / (precision + recall);
    return { hits, found: found.length, expected: want.size, precision, recall, f1 };
};

/** The golden-set run for a configuration, against whichever provider the environment names (M9-T08). */
export class ProviderEvaluator implements AiEvaluator {
    constructor(
        private readonly provider: AiProvider,
        private readonly library: () => Promise<readonly LibraryEntry[]>,
        private readonly usage: UsageSink,
        private readonly maxTokens = 1200,
    ) {}

    public get configured(): boolean {
        return this.provider.configured;
    }

    public async evaluate(
        config: Pick<AiConfigVersionDoc, "prompt" | "primary" | "fallback" | "routing"> & {
            version?: number;
        },
        cases: readonly AiGoldenCaseDoc[],
    ): Promise<AiEvaluationOutcome> {
        const library = await this.library();
        const allowed = new Set(library.map((entry) => entry.key));
        const model =
            config.routing.find((r) => r.task === "brief_analysis")?.model ?? config.primary;
        const instruction = `Prompt version: ${config.prompt}.`;

        let totalHits = 0;
        let totalFound = 0;
        let totalExpected = 0;
        const results: { number: number; passed: boolean }[] = [];
        for (const testCase of cases) {
            const found = await this.ask(model, config, library, instruction, testCase, allowed);
            const score = scoreCase(testCase.expectedFeatures, found);
            totalHits += score.hits;
            totalFound += score.found;
            totalExpected += score.expected;
            results.push({
                number: testCase.number,
                passed: score.f1 * 100 >= Math.min(ai_live_gate.precision, ai_live_gate.recall),
            });
        }
        return {
            precision: totalFound === 0 ? 0 : (totalHits / totalFound) * 100,
            recall: totalExpected === 0 ? 100 : (totalHits / totalExpected) * 100,
            results,
        };
    }

    private async ask(
        model: string,
        config: Pick<AiConfigVersionDoc, "fallback"> & { version?: number },
        library: readonly LibraryEntry[],
        instruction: string,
        testCase: AiGoldenCaseDoc,
        allowed: ReadonlySet<string>,
    ): Promise<string[]> {
        const attempt = async (name: string): Promise<string[]> => {
            try {
                const reply = await this.provider.chat({
                    model: name,
                    system: system(library, instruction),
                    user: testCase.brief,
                    maxTokens: this.maxTokens,
                    json: true,
                });
                await this.usage.record({
                    configVersion: config.version ?? null,
                    promptTokens: reply.promptTokens,
                    completionTokens: reply.completionTokens,
                    ok: true,
                });
                return parseFeatures(reply.text, allowed);
            } catch (error) {
                await this.usage.record({
                    configVersion: config.version ?? null,
                    promptTokens: 0,
                    completionTokens: 0,
                    ok: false,
                });
                throw error;
            }
        };
        try {
            return await attempt(model);
        } catch (error) {
            if (!(error instanceof AiProviderError) || config.fallback === model) throw error;
            return attempt(config.fallback);
        }
    }
}
