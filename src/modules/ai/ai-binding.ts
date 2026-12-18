import { AiUsageModel } from "@modules/ai/models/ai-usage.model.js";
import { LibraryFeatureModel } from "@modules/library/models/library-feature.model.js";
import { unconfiguredEvaluator, type AiEvaluator } from "@modules/ai/ai-evaluator.js";
import { providerFromEnv, type AiProvider } from "@modules/ai/ai-provider.js";
import { ProviderEvaluator } from "@modules/ai/ai-provider-evaluator.js";

/** The one place the provider is bound to the governance flow (M9-T08). */
export const bindEvaluator = (provider: AiProvider = providerFromEnv()): AiEvaluator =>
    provider.configured
        ? new ProviderEvaluator(
              provider,
              async () => {
                  const rows = await LibraryFeatureModel.find()
                      .select({ key: 1, name: 1 })
                      .sort({ key: 1 })
                      .lean()
                      .exec();
                  return rows.map((row) => ({ key: row.key, name: row.name }));
              },
              {
                  record: async (entry) => {
                      await AiUsageModel.create({
                          ...entry,
                          task: "brief_analysis",
                          at: new Date(),
                      });
                  },
              },
          )
        : unconfiguredEvaluator;

export const defaultAiModel = (provider: AiProvider = providerFromEnv()): string | null =>
    provider.defaultModel;
