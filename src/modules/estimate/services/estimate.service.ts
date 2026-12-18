import { PreconditionFailedError, ValidationError } from "@shared/errors/app.error.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { libraryService, type LibraryService } from "@modules/library/services/library.service.js";
import {
    rateCardService,
    type RateCardService,
} from "@modules/rates/services/rate-card.service.js";
import { priceEstimate, type EstimatePrice } from "@modules/estimate/estimate.pricing.js";
import {
    computeEstimate,
    type EstimateCatalog,
    type EstimateConfidence,
    type EstimateDriverHours,
    type EstimateRangeHours,
    type EstimateRoleHours,
} from "@modules/estimate/estimate.engine.js";
import { estimateRulesService } from "@modules/estimate/services/estimate-rules.service.js";
import type { EstimatePreviewInput } from "@modules/estimate/estimate.schemas.js";

/**
 * The estimation service that an API call (and later the brief pipeline, M9-T06/M9-T09) talks to.
 *
 * It reads the **published** library version — never the draft — so an estimate is always reproducible against a
 * version number. Money comes from the newest **published** rate card (N-RATE-01); with no card, or a card that
 * leaves needed work unpriced, `price` is `null` and `priceBlocked` says why.
 */
export class EstimateService {
    constructor(
        private readonly library: Pick<LibraryService, "publishedFeatures"> = libraryService,
        private readonly audit: AuditService = auditService,
        private readonly rates: Pick<RateCardService, "publishedCard"> = rateCardService,
    ) {}

    public async preview(
        input: EstimatePreviewInput,
        actorId: string,
    ): Promise<{
        libraryVersion: number;
        libraryFeatures: number;
        risk: number;
        full: EstimateRangeHours;
        mvp: EstimateRangeHours;
        roles: readonly EstimateRoleHours[];
        drivers: readonly EstimateDriverHours[];
        timelineWeeks: readonly [number, number];
        confidence: EstimateConfidence;
        price: EstimatePrice | null;
        priceBlocked: { row: string; reason: string } | null;
        coefficients: Record<string, unknown>;
    }> {
        const published = await this.library.publishedFeatures();
        if (!published) {
            throw new PreconditionFailedError(
                "No feature library version is published yet, so nothing can be estimated.",
            );
        }

        const catalog: EstimateCatalog = Object.fromEntries(
            published.features.map((feature) => [
                feature.key,
                {
                    key: feature.key,
                    name: feature.name,
                    optimistic: feature.hours.optimistic,
                    likely: feature.hours.mostLikely,
                    pessimistic: feature.hours.pessimistic,
                },
            ]),
        );

        const missing = [...new Set([...input.featureKeys, ...(input.mvpKeys ?? [])])].filter(
            (key) => !(key in catalog),
        );
        if (missing.length > 0) {
            throw new ValidationError(
                missing.map((key) => ({
                    field: "featureKeys",
                    message: `"${key}" is not in the published library (v${published.version}).`,
                })),
            );
        }

        const mvpKeys = input.mvpKeys ?? [];
        const card = await this.rates.publishedCard();
        const rules = await estimateRulesService.current();
        const result = computeEstimate(
            {
                catalog,
                featureKeys: input.featureKeys,
                mvpKeys,
                openQuestions: input.openQuestions ?? 0,
                integ: input.integ,
                answers: input.answers,
            },
            rules.coefficients,
        );

        // The audit rule for privileged POSTs is the reason this is recorded; the useful part is that a quoted
        // number can always be traced back to the library version it came from.
        await this.audit.record({
            event: "estimate.previewed",
            actorId,
            targetType: "library",
            targetId: published.id,
            metadata: {
                libraryVersion: published.version,
                featureCount: input.featureKeys.length,
                gate: result.confidence.gate,
            },
        });

        const priced = priceEstimate(result, card);

        return {
            libraryVersion: published.version,
            ...result,
            price: priced.price,
            priceBlocked: priced.blocked,
            coefficients: { ...rules.coefficients, rulesVersion: rules.version },
        };
    }
}

export const estimateService = new EstimateService();
