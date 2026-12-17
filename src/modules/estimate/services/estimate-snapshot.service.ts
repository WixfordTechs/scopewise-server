import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import {
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
} from "@shared/errors/app.error.js";
import {
    reviewIntakeService,
    type ReviewIntakeService,
} from "@modules/review/services/review-intake.service.js";
import { libraryService, type LibraryService } from "@modules/library/services/library.service.js";
import {
    rateCardService,
    type RateCardService,
} from "@modules/rates/services/rate-card.service.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { ScopePackModel, packLabel } from "@modules/scope/models/scope-pack.model.js";
import { estimateRulesService } from "@modules/estimate/services/estimate-rules.service.js";
import { computeEstimate, type EstimateCatalog } from "@modules/estimate/estimate.engine.js";
import { priceEstimate } from "@modules/estimate/estimate.pricing.js";
import {
    estimate_coefficients,
    estimate_validity_days,
} from "@modules/estimate/estimate.constants.js";
import {
    EstimateSnapshotModel,
    snapshotChecksum,
    type EstimateSnapshotDoc,
} from "@modules/estimate/models/estimate-snapshot.model.js";

/**
 * Immutable estimate snapshots (M9-T11).
 *
 * A snapshot is issued from a **locked Scope Pack** and the **published** library (and rate card, for the version
 * number), so a number shown today can always be explained later: the pack, the library version and checksum, the
 * coefficients and the filter inputs are all in the row and never change.
 *
 * Two honest refusals instead of a fabricated estimate:
 *  - no locked Scope Pack → 412 ("no price before confirmed scope", plan §rules 2);
 *  - a feature in the pack that the published library has no hours for → 412 naming the missing keys ("estimate
 *    not ready"), rather than pricing it at zero.
 *
 * Re-issuing with nothing changed is a 412 while the current snapshot is still valid; once it has expired (30 days,
 * `estimate_validity_days`) the same inputs may be issued again with a fresh window, as a new numbered version.
 */
export class EstimateSnapshotService {
    constructor(
        private readonly library: Pick<LibraryService, "publishedFeatures"> = libraryService,
        private readonly rates: Pick<RateCardService, "publishedCard"> = rateCardService,
        private readonly audit: AuditService = auditService,
        /** Resolved when used, not at load: the review intake reaches back here through the CRM (an import cycle). */
        private readonly intake?: Pick<ReviewIntakeService, "route">,
    ) {}

    public async current(userId: string, briefId: string) {
        const brief = await this.ownedBrief(userId, briefId);
        const now = new Date();
        const [latest, pack, published, card] = await Promise.all([
            EstimateSnapshotModel.findOne({ briefId: brief._id }).sort({ number: -1 }).exec(),
            ScopePackModel.findOne({ briefId: brief._id, status: "locked" }).exec(),
            this.library.publishedFeatures(),
            this.rates.publishedCard(),
        ]);

        // `current` means a live, unexpired snapshot; an expired one is history, not something to show as valid.
        const current = latest?.status === "current" && latest.expiresAt > now ? latest : null;
        // A new snapshot would differ if anything it is pinned to has moved.
        const pendingChange =
            current === null ||
            current.scopePackNumber !== pack?.number ||
            current.scopePackChecksum !== pack?.checksum ||
            current.libraryVersion !== published?.version ||
            current.rateCardVersion !== (card?.version ?? null);

        return {
            current: current ? this.toView(current, now) : null,
            latestNumber: latest?.number ?? 0,
            nextNumber: (latest?.number ?? 0) + 1,
            pendingChange,
            validityDays: estimate_validity_days,
        };
    }

    public async history(userId: string, briefId: string) {
        const brief = await this.ownedBrief(userId, briefId);
        const now = new Date();
        const rows = await EstimateSnapshotModel.find({ briefId: brief._id })
            .sort({ number: -1 })
            .limit(50)
            .exec();

        return {
            versions: rows.map((row) => ({
                number: row.number,
                state: this.stateOf(row, now),
                scopePack: {
                    number: row.scopePackNumber,
                    label: packLabel(row.scopePackNumber),
                },
                libraryVersion: row.libraryVersion,
                rateCardVersion: row.rateCardVersion,
                gate: row.confidence.gate,
                score: row.confidence.score,
                issuedAt: row.issuedAt.toISOString(),
                expiresAt: row.expiresAt.toISOString(),
            })),
        };
    }

    public async byNumber(userId: string, briefId: string, number: number) {
        const brief = await this.ownedBrief(userId, briefId);
        const row = await EstimateSnapshotModel.findOne({ briefId: brief._id, number }).exec();
        if (!row) throw new NotFoundError(`Estimate #${number} was not found.`);
        return this.toView(row, new Date());
    }

    public async create(
        userId: string,
        briefId: string,
        options: { session?: ClientSession } = {},
    ) {
        const brief = await this.ownedBrief(userId, briefId);
        const work = async (session: ClientSession) => {
            const pack = await ScopePackModel.findOne({ briefId: brief._id, status: "locked" })
                .session(session)
                .exec();
            if (!pack) {
                throw new PreconditionFailedError(
                    "No price before a confirmed scope: confirm your Scope Pack first.",
                );
            }

            const published = await this.library.publishedFeatures();
            if (!published) {
                throw new PreconditionFailedError(
                    "No Feature Library version is published yet, so nothing can be estimated.",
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
            const featureKeys = pack.features.map((feature) => feature.key);
            const missing = featureKeys.filter((key) => !(key in catalog));
            if (missing.length > 0) {
                throw new PreconditionFailedError(
                    `Estimate not ready: the published Feature Library (v${published.version}) has no hours for ${missing.join(", ")}. Nothing is estimated until Product adds them.`,
                );
            }

            const card = await this.rates.publishedCard();
            const mvpKeys = pack.features
                .filter((feature) => feature.mvp)
                .map((feature) => feature.key);
            const inputs: EstimateSnapshotDoc["inputs"] = {
                featureKeys,
                mvpKeys,
                openQuestions: pack.openQuestions.length,
                integ: pack.answers.integ ?? null,
                answers: { ...pack.answers },
            };
            const rules = await estimateRulesService.current();
            const result = computeEstimate(
                {
                    catalog,
                    featureKeys,
                    mvpKeys,
                    openQuestions: inputs.openQuestions,
                    integ: inputs.integ ?? undefined,
                    answers: inputs.answers,
                },
                rules.coefficients,
            );
            const priced = priceEstimate(result, card);
            const coefficients: Record<string, unknown> = {
                ...rules.coefficients,
                rulesVersion: rules.version,
            };
            const checksum = snapshotChecksum({
                scopePackChecksum: pack.checksum,
                libraryVersion: published.version,
                libraryChecksum: published.checksum,
                rateCardVersion: card?.version ?? null,
                inputs,
                coefficients,
            });

            const now = new Date();
            const latest = await EstimateSnapshotModel.findOne({ briefId: brief._id })
                .sort({ number: -1 })
                .session(session)
                .exec();
            if (
                latest?.status === "current" &&
                latest.checksum === checksum &&
                latest.expiresAt > now
            ) {
                throw new PreconditionFailedError(
                    `Nothing has changed since estimate #${latest.number}, which is still valid until ${latest.expiresAt.toISOString().slice(0, 10)}.`,
                );
            }

            if (latest?.status === "current") {
                await EstimateSnapshotModel.updateOne(
                    { _id: latest._id, status: "current" },
                    { $set: { status: "superseded", supersededAt: now } },
                    { session },
                ).exec();
            }

            const number = (latest?.number ?? 0) + 1;
            const expiresAt = new Date(now.getTime() + estimate_validity_days * 86_400_000);
            const created = await EstimateSnapshotModel.create(
                [
                    {
                        briefId: brief._id,
                        number,
                        status: "current",
                        scopePackNumber: pack.number,
                        scopePackChecksum: pack.checksum,
                        libraryVersion: published.version,
                        libraryChecksum: published.checksum,
                        rateCardVersion: card?.version ?? null,
                        inputs,
                        risk: result.risk,
                        full: { ...result.full },
                        mvp: { ...result.mvp },
                        roles: result.roles.map((role) => ({ ...role })),
                        drivers: result.drivers.map((driver) => ({ ...driver })),
                        timelineWeeks: [result.timelineWeeks[0], result.timelineWeeks[1]],
                        confidence: { ...result.confidence },
                        price: priced.price,
                        priceBlocked: priced.blocked,
                        coefficients,
                        validityDays: estimate_validity_days,
                        issuedAt: now,
                        expiresAt,
                        supersededAt: null,
                        checksum,
                        createdAt: now,
                    },
                ],
                { session },
            );
            const row = created[0] as unknown as EstimateSnapshotDoc;

            await this.audit.record(
                {
                    event: "estimate.snapshot_created",
                    actorId: userId,
                    targetType: "user",
                    targetId: userId,
                    metadata: {
                        briefId: brief._id.toString(),
                        number,
                        scopePackNumber: pack.number,
                        libraryVersion: published.version,
                        rateCardVersion: card?.version ?? null,
                        gate: result.confidence.gate,
                        score: result.confidence.score,
                        expiresAt: expiresAt.toISOString(),
                    },
                },
                { session },
            );

            if (result.confidence.gate !== "range") {
                await (this.intake ?? reviewIntakeService).route(
                    {
                        briefId: brief._id,
                        snapshotId: row._id,
                        pack,
                        hours: new Map(
                            published.features.map((feature) => [
                                feature.key,
                                {
                                    o: feature.hours.optimistic,
                                    m: feature.hours.mostLikely,
                                    p: feature.hours.pessimistic,
                                },
                            ]),
                        ),
                        gate: result.confidence.gate,
                        confidence: result.confidence.score,
                        fullExpectedHours: result.full.expectedHours,
                    },
                    session,
                );
            }

            return this.toView(row, now);
        };

        return options.session ? work(options.session) : withTransaction(work);
    }

    private async ownedBrief(userId: string, briefId: string) {
        if (!Types.ObjectId.isValid(briefId))
            throw new InvalidIdError("That brief id is not valid.");
        const brief = await BriefModel.findOne({
            _id: new Types.ObjectId(briefId),
            userId: new Types.ObjectId(userId),
        }).exec();
        if (!brief) throw new NotFoundError("That brief was not found.");
        return brief;
    }

    /**
     * The customer sees a price range only at the `range` gate (N-AI-01: below it, no number at all) and never the
     * rates, the lines or the PM share. Otherwise the reason is the gate or, when the gate allows a number, the
     * rate-card state recorded at issue time.
     */
    private priceView(row: EstimateSnapshotDoc, gate: string) {
        if (gate !== "range") {
            return {
                price: null,
                priceBlocked: {
                    row: "N-AI-01",
                    reason: "A price is shown only when the estimate has enough confidence for a range.",
                },
            };
        }
        if (row.price === null || row.price === undefined) {
            return {
                price: null,
                priceBlocked: row.priceBlocked
                    ? { row: row.priceBlocked.row, reason: row.priceBlocked.reason }
                    : { row: "rate-card", reason: "No price was issued with this estimate." },
            };
        }
        return {
            price: {
                currency: row.price.currency,
                exponent: row.price.exponent,
                rateCardVersion: row.price.rateCardVersion,
                lowMinor: row.price.low.totalMinor,
                highMinor: row.price.high.totalMinor,
            },
            priceBlocked: null,
        };
    }

    private stateOf(row: EstimateSnapshotDoc, now: Date): "valid" | "expired" | "superseded" {
        if (row.status === "superseded") return "superseded";
        return row.expiresAt > now ? "valid" : "expired";
    }

    /**
     * The customer-facing shape. N-AI-01 decides what may be shown: only the `range` gate shows hours and weeks;
     * `analyst` and `no_number` carry the gate and the reason with no number at all. Price follows `priceView`.
     */
    private toView(row: EstimateSnapshotDoc, now: Date) {
        const gate = row.confidence.gate;
        return {
            briefId: row.briefId.toString(),
            number: row.number,
            state: this.stateOf(row, now),
            scopePack: {
                number: row.scopePackNumber,
                label: packLabel(row.scopePackNumber),
                checksum: row.scopePackChecksum,
            },
            libraryVersion: row.libraryVersion,
            rateCardVersion: row.rateCardVersion,
            issuedAt: row.issuedAt.toISOString(),
            expiresAt: row.expiresAt.toISOString(),
            validityDays: row.validityDays,
            supersededAt: row.supersededAt?.toISOString() ?? null,
            confidence: {
                score: row.confidence.score,
                level: row.confidence.level,
                gate,
                reason: row.confidence.reason,
            },
            estimated:
                gate === "range"
                    ? {
                          // Read the numbers explicitly: spreading a Mongoose subdocument yields its internals.
                          full: {
                              expectedHours: row.full.expectedHours,
                              lowHours: row.full.lowHours,
                              highHours: row.full.highHours,
                          },
                          mvp: {
                              expectedHours: row.mvp.expectedHours,
                              lowHours: row.mvp.lowHours,
                              highHours: row.mvp.highHours,
                          },
                          timelineWeeks: [row.timelineWeeks[0], row.timelineWeeks[1]],
                      }
                    : null,
            ...this.priceView(row, gate),
        };
    }
}

export const estimateSnapshotService = new EstimateSnapshotService();
