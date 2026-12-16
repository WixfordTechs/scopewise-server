import { createHash } from "node:crypto";
import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import {
    ConflictError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
    ServiceUnavailableError,
    ValidationError,
    VersionConflictError,
} from "@shared/errors/app.error.js";
import {
    ai_evaluations_shown,
    ai_live_gate,
    ai_task_labels,
    ai_tasks,
    ai_usage_window_days,
    type AiTask,
} from "@modules/ai/ai.constants.js";
import type {
    AiSnapshot,
    AiStateVersionInput,
    CreateGoldenCaseInput,
    GoldenCasesPage,
    GoldenCasesQuery,
    ProposeAiInput,
    SaveAiSettingsInput,
} from "@modules/ai/ai.schemas.js";
import type { AiEvaluator } from "@modules/ai/ai-evaluator.js";
import { bindEvaluator, defaultAiModel } from "@modules/ai/ai-binding.js";
import { AiProviderError } from "@modules/ai/ai-provider.js";
import {
    AiConfigVersionModel,
    type AiConfigVersionDoc,
} from "@modules/ai/models/ai-config-version.model.js";
import { AiEvaluationModel, type AiEvaluationDoc } from "@modules/ai/models/ai-evaluation.model.js";
import {
    AiGoldenCaseModel,
    type AiGoldenCaseDoc,
} from "@modules/ai/models/ai-golden-case.model.js";
import { AiSettingsModel } from "@modules/ai/models/ai-settings.model.js";
import { AiStateModel } from "@modules/ai/models/ai-state.model.js";
import { AiUsageModel } from "@modules/ai/models/ai-usage.model.js";
import { calendarService } from "@modules/calendar/services/calendar.service.js";

/**
 * AI governance (M9-T14): immutable configurations, propose → test → make live, a cost budget and the golden set.
 *
 * What this deliberately does **not** do is call a provider. Evaluation goes through the {@link AiEvaluator}
 * seam, which is unconfigured until M9-T08; an unconfigured run is refused, so nothing can be marked live on a
 * score nobody measured. Money is not tracked either — the budget is in tokens (see `ai-usage.model.ts`).
 */

const unconfiguredMessage =
    "No AI provider is configured yet, so the golden set cannot be run. Nothing was changed.";

type ConfigShape = Pick<AiConfigVersionDoc, "prompt" | "primary" | "fallback" | "routing">;

const checksumOfConfig = (config: ConfigShape): string =>
    createHash("sha256")
        .update(
            JSON.stringify([
                config.prompt,
                config.primary,
                config.fallback,
                [...config.routing]
                    .sort((a, b) => a.task.localeCompare(b.task))
                    .map((entry) => [entry.task, entry.model]),
            ]),
        )
        .digest("hex");

const checksumOfCases = (cases: readonly AiGoldenCaseDoc[]): string =>
    createHash("sha256")
        .update(
            JSON.stringify(
                [...cases]
                    .sort((a, b) => a.number - b.number)
                    .map((c) => [c.number, c.title, c.language, c.brief, c.expectedFeatures]),
            ),
        )
        .digest("hex");

const round1 = (value: number): number => Math.round(value * 10) / 10;
const passesGate = (e: Pick<AiEvaluationDoc, "precision" | "recall">): boolean =>
    e.precision >= ai_live_gate.precision && e.recall >= ai_live_gate.recall;

const toConfig = (row: AiConfigVersionDoc) => ({
    version: row.version,
    prompt: row.prompt,
    primary: row.primary,
    fallback: row.fallback,
    routing: row.routing.map((entry) => ({ task: entry.task, model: entry.model })),
    checksum: row.checksum,
    createdAt: row.createdAt.toISOString(),
});

const duplicateKey = (error: unknown): boolean => (error as { code?: unknown }).code === 11000;

export class AiService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly evaluator: AiEvaluator = bindEvaluator(),
    ) {}

    /* --------------------------------- reads --------------------------------- */

    public async snapshot(session?: ClientSession): Promise<AiSnapshot> {
        const s = session ?? null;
        const [state, settings, activeCases, allConfigs, evaluationRows, timeZone] =
            await Promise.all([
                AiStateModel.findOne({ singleton: "state" }).session(s).exec(),
                AiSettingsModel.findOne({ singleton: "settings" }).session(s).exec(),
                AiGoldenCaseModel.find({ archivedAt: null }).session(s).exec(),
                AiConfigVersionModel.find().sort({ version: -1 }).session(s).exec(),
                AiEvaluationModel.find()
                    .sort({ seq: -1 })
                    .limit(ai_evaluations_shown)
                    .session(s)
                    .exec(),
                calendarService.current().then((c) => c.timeZone),
            ]);

        const byVersion = new Map(allConfigs.map((row) => [row.version, row]));
        const goldenChecksum = checksumOfCases(activeCases);
        const toEvaluation = (row: AiEvaluationDoc) => {
            const config = byVersion.get(row.configVersion);
            return {
                id: row.seq,
                configVersion: row.configVersion,
                prompt: config?.prompt ?? "",
                model: config?.primary ?? "",
                precision: row.precision,
                recall: row.recall,
                cases: row.cases,
                passes: passesGate(row),
                stale: row.goldenChecksum !== goldenChecksum,
                at: row.at.toISOString(),
            };
        };

        const liveRow = state?.liveConfigVersion
            ? byVersion.get(state.liveConfigVersion)
            : undefined;
        const pendingRow = state?.pendingConfigVersion
            ? byVersion.get(state.pendingConfigVersion)
            : undefined;
        const pendingEvaluation = pendingRow
            ? await AiEvaluationModel.findOne({ configVersion: pendingRow.version })
                  .sort({ seq: -1 })
                  .session(s)
                  .exec()
            : null;

        const usage = await this.usageSummary(timeZone, s);
        const dailyTokenBudget = settings?.dailyTokenBudget ?? 0;

        return {
            version: state?.version ?? 0,
            settings: {
                dailyTokenBudget,
                perCallTokenCap: settings?.perCallTokenCap ?? 0,
                version: settings?.version ?? 0,
                isSet: settings !== null,
            },
            budget: {
                dailyTokenBudget,
                usedToday: usage.usedToday,
                exhausted: usage.usedToday >= dailyTokenBudget,
            },
            evaluatorConfigured: this.evaluator.configured,
            defaultModel: defaultAiModel(),
            gate: { ...ai_live_gate },
            tasks: ai_tasks.map((key) => ({ key, label: ai_task_labels[key] })),
            live: liveRow ? toConfig(liveRow) : null,
            pending: pendingRow
                ? {
                      config: toConfig(pendingRow),
                      evaluation: pendingEvaluation ? toEvaluation(pendingEvaluation) : null,
                  }
                : null,
            evaluations: evaluationRows.map(toEvaluation),
            usage: { daily: usage.daily, byTask: usage.byTask },
            goldenSet: {
                active: activeCases.length,
                failing: activeCases.filter((c) => c.lastResult === "fail").length,
            },
            known: {
                models: [
                    ...new Set(
                        allConfigs.flatMap((c) => [
                            c.primary,
                            c.fallback,
                            ...c.routing.map((r) => r.model),
                        ]),
                    ),
                ].sort(),
                prompts: [...new Set(allConfigs.map((c) => c.prompt))].sort(),
            },
        };
    }

    private async usageSummary(timeZone: string, session: ClientSession | null) {
        const since = new Date(Date.now() - (ai_usage_window_days + 1) * 86_400_000);
        const [days, tasks] = await Promise.all([
            AiUsageModel.aggregate<{ _id: string; tokens: number; calls: number }>([
                { $match: { at: { $gte: since } } },
                {
                    $group: {
                        _id: {
                            $dateToString: { format: "%Y-%m-%d", date: "$at", timezone: timeZone },
                        },
                        tokens: { $sum: { $add: ["$promptTokens", "$completionTokens"] } },
                        calls: { $sum: 1 },
                    },
                },
            ])
                .session(session)
                .exec(),
            AiUsageModel.aggregate<{ _id: AiTask; tokens: number; calls: number; failed: number }>([
                { $match: { at: { $gte: since } } },
                {
                    $group: {
                        _id: "$task",
                        tokens: { $sum: { $add: ["$promptTokens", "$completionTokens"] } },
                        calls: { $sum: 1 },
                        failed: { $sum: { $cond: ["$ok", 0, 1] } },
                    },
                },
            ])
                .session(session)
                .exec(),
        ]);

        const localDay = new Intl.DateTimeFormat("en-CA", {
            timeZone,
            year: "numeric",
            month: "2-digit",
            day: "2-digit",
        });
        const byDay = new Map(days.map((d) => [d._id, d]));
        const daily = Array.from({ length: ai_usage_window_days }, (_, i) => {
            const day = localDay.format(
                new Date(Date.now() - (ai_usage_window_days - 1 - i) * 86_400_000),
            );
            const hit = byDay.get(day);
            return { day, tokens: hit?.tokens ?? 0, calls: hit?.calls ?? 0 };
        });
        const byTask = new Map(tasks.map((t) => [t._id, t]));
        return {
            usedToday: daily[daily.length - 1]?.tokens ?? 0,
            daily,
            byTask: ai_tasks.map((task) => {
                const hit = byTask.get(task);
                return {
                    task,
                    label: ai_task_labels[task],
                    calls: hit?.calls ?? 0,
                    avgTokens: hit && hit.calls > 0 ? Math.round(hit.tokens / hit.calls) : 0,
                    failedCalls: hit?.failed ?? 0,
                };
            }),
        };
    }

    public async goldenCases(
        query: GoldenCasesQuery,
        session?: ClientSession,
    ): Promise<GoldenCasesPage> {
        const rows = await AiGoldenCaseModel.find({ archivedAt: null })
            .sort({ number: 1 })
            .limit(query.limit + 1)
            .session(session ?? null)
            .exec();
        return {
            items: rows.slice(0, query.limit).map((row) => ({
                id: row._id.toString(),
                key: `GB-${String(row.number).padStart(3, "0")}`,
                title: row.title,
                language: row.language,
                features: row.expectedFeatures.length,
                last: row.lastResult,
                createdAt: row.createdAt.toISOString(),
            })),
            meta: { limit: query.limit, hasNext: rows.length > query.limit },
        };
    }

    /**
     * Whether AI may be called right now: a live configuration, a budget someone chose, and tokens left today.
     * The deterministic estimate engine does not ask — it always runs (N-AI-02).
     */
    public async isEnabled(): Promise<boolean> {
        const snap = await this.snapshot();
        return snap.live !== null && snap.budget.dailyTokenBudget > 0 && !snap.budget.exhausted;
    }

    /** The write M9-T08's provider adapter will call after each metered request. */
    public async recordUsage(entry: {
        task: AiTask;
        configVersion: number | null;
        promptTokens: number;
        completionTokens: number;
        ok: boolean;
    }): Promise<void> {
        await AiUsageModel.create({ ...entry, at: new Date() });
    }

    /* -------------------------------- commands -------------------------------- */

    private async inTransaction(
        session: ClientSession | undefined,
        work: (txn: ClientSession) => Promise<void>,
    ): Promise<AiSnapshot> {
        if (session) {
            await work(session);
            return this.snapshot(session);
        }
        await withTransaction(work);
        return this.snapshot();
    }

    /** Compare-and-set on the state row; `0` means it has never been written. */
    private async moveState(
        txn: ClientSession,
        expected: number,
        patch: { liveConfigVersion?: number | null; pendingConfigVersion?: number | null },
    ): Promise<void> {
        if (expected === 0) {
            try {
                await AiStateModel.create(
                    [
                        {
                            singleton: "state",
                            liveConfigVersion: patch.liveConfigVersion ?? null,
                            pendingConfigVersion: patch.pendingConfigVersion ?? null,
                            version: 1,
                        },
                    ],
                    { session: txn },
                );
            } catch (error) {
                if (duplicateKey(error)) throw new VersionConflictError("Version conflict");
                throw error;
            }
            return;
        }
        const moved = await AiStateModel.findOneAndUpdate(
            { singleton: "state", version: expected },
            { $set: patch, $inc: { version: 1 } },
            { session: txn, returnDocument: "after" },
        ).exec();
        if (!moved) throw new VersionConflictError("Version conflict");
    }

    public async propose(
        actorId: string,
        input: ProposeAiInput,
        session?: ClientSession,
    ): Promise<AiSnapshot> {
        return this.inTransaction(session, async (txn) => {
            const candidate: ConfigShape = {
                prompt: input.prompt,
                primary: input.primary,
                fallback: input.fallback,
                routing: input.routing,
            };
            const checksum = checksumOfConfig(candidate);
            const state = await AiStateModel.findOne({ singleton: "state" }).session(txn).exec();
            if (state && input.version !== state.version) {
                throw new VersionConflictError("Version conflict");
            }
            const compare = [state?.liveConfigVersion, state?.pendingConfigVersion].filter(
                (v): v is number => typeof v === "number",
            );
            const existing = compare.length
                ? await AiConfigVersionModel.find({ version: { $in: compare } })
                      .session(txn)
                      .exec()
                : [];
            if (existing.some((row) => row.checksum === checksum)) {
                throw new PreconditionFailedError(
                    "That is already the live or pending configuration, so there is nothing to propose.",
                );
            }

            const latest = await AiConfigVersionModel.findOne()
                .sort({ version: -1 })
                .session(txn)
                .exec();
            const version = (latest?.version ?? 0) + 1;
            try {
                await AiConfigVersionModel.create(
                    [
                        {
                            ...candidate,
                            version,
                            checksum,
                            createdBy: new Types.ObjectId(actorId),
                            createdAt: new Date(),
                        },
                    ],
                    { session: txn },
                );
            } catch (error) {
                if (duplicateKey(error)) throw new VersionConflictError("Version conflict");
                throw error;
            }
            await this.moveState(txn, input.version, { pendingConfigVersion: version });
            await this.audit.record(
                {
                    event: "ai.config_proposed",
                    actorId,
                    targetType: "ai",
                    metadata: { version, checksum },
                },
                { session: txn },
            );
        });
    }

    public async discard(
        actorId: string,
        input: AiStateVersionInput,
        session?: ClientSession,
    ): Promise<AiSnapshot> {
        return this.inTransaction(session, async (txn) => {
            const state = await AiStateModel.findOne({ singleton: "state" }).session(txn).exec();
            if (state && input.version !== state.version)
                throw new VersionConflictError("Version conflict");
            if (!state?.pendingConfigVersion) {
                throw new ConflictError("There is no pending change to discard.");
            }
            await this.moveState(txn, input.version, { pendingConfigVersion: null });
            await this.audit.record(
                {
                    event: "ai.proposal_discarded",
                    actorId,
                    targetType: "ai",
                    metadata: { version: state.pendingConfigVersion },
                },
                { session: txn },
            );
        });
    }

    /**
     * Run the golden set against the pending (or live) configuration and record the score.
     *
     * Not an idempotent transactional command: the provider call is external work that must not hold a database
     * transaction open. Only the recording is transactional. A repeat is a second, separate immutable run.
     */
    public async evaluate(actorId: string, target: "pending" | "live"): Promise<AiSnapshot> {
        if (!this.evaluator.configured) throw new ConflictError(unconfiguredMessage);

        const state = await AiStateModel.findOne({ singleton: "state" }).exec();
        const configVersion =
            target === "pending" ? state?.pendingConfigVersion : state?.liveConfigVersion;
        if (!configVersion) {
            throw new ConflictError(
                target === "pending"
                    ? "Propose a change first."
                    : "There is no live configuration to run.",
            );
        }
        const config = await AiConfigVersionModel.findOne({ version: configVersion }).exec();
        if (!config) throw new NotFoundError("That configuration no longer exists.");
        const cases = await AiGoldenCaseModel.find({ archivedAt: null }).sort({ number: 1 }).exec();
        if (cases.length === 0) {
            throw new ValidationError([
                { field: "cases", message: "Add golden-set cases before running an evaluation." },
            ]);
        }

        const goldenChecksum = checksumOfCases(cases);
        let outcome;
        try {
            outcome = await this.evaluator.evaluate(config, cases);
        } catch (error) {
            if (error instanceof AiProviderError) {
                throw new ServiceUnavailableError(
                    `${error.message} Nothing was recorded. Try again.`,
                );
            }
            throw error;
        }

        await withTransaction(async (txn) => {
            const latest = await AiEvaluationModel.findOne().sort({ seq: -1 }).session(txn).exec();
            const seq = (latest?.seq ?? 0) + 1;
            try {
                await AiEvaluationModel.create(
                    [
                        {
                            seq,
                            configVersion,
                            goldenChecksum,
                            cases: cases.length,
                            precision: round1(outcome.precision),
                            recall: round1(outcome.recall),
                            by: new Types.ObjectId(actorId),
                            at: new Date(),
                        },
                    ],
                    { session: txn },
                );
            } catch (error) {
                if (duplicateKey(error)) {
                    throw new ConflictError("Another run finished at the same moment. Run again.");
                }
                throw error;
            }
            for (const result of outcome.results) {
                await AiGoldenCaseModel.updateOne(
                    { number: result.number },
                    { $set: { lastResult: result.passed ? "pass" : "fail" } },
                    { session: txn },
                ).exec();
            }
            await this.audit.record(
                {
                    event: "ai.evaluation_recorded",
                    actorId,
                    targetType: "ai",
                    metadata: {
                        configVersion,
                        precision: round1(outcome.precision),
                        recall: round1(outcome.recall),
                        cases: cases.length,
                    },
                },
                { session: txn },
            );
        });
        return this.snapshot();
    }

    public async makeLive(
        actorId: string,
        input: AiStateVersionInput,
        session?: ClientSession,
    ): Promise<AiSnapshot> {
        return this.inTransaction(session, async (txn) => {
            const state = await AiStateModel.findOne({ singleton: "state" }).session(txn).exec();
            if (state && input.version !== state.version)
                throw new VersionConflictError("Version conflict");
            const pending = state?.pendingConfigVersion;
            if (!state || !pending)
                throw new ConflictError("There is no pending change to make live.");

            const run = await AiEvaluationModel.findOne({ configVersion: pending })
                .sort({ seq: -1 })
                .session(txn)
                .exec();
            if (!run)
                throw new ConflictError("Run the golden set on this change before making it live.");

            const cases = await AiGoldenCaseModel.find({ archivedAt: null }).session(txn).exec();
            if (run.goldenChecksum !== checksumOfCases(cases)) {
                throw new ConflictError(
                    "The golden set changed after the last run. Run it again before making this live.",
                );
            }
            if (!passesGate(run)) {
                throw new ConflictError(
                    `Precision and recall must both be ${ai_live_gate.precision}% or higher (this run: ${run.precision}% and ${run.recall}%).`,
                );
            }

            await this.moveState(txn, input.version, {
                liveConfigVersion: pending,
                pendingConfigVersion: null,
            });
            await this.audit.record(
                {
                    event: "ai.config_live",
                    actorId,
                    targetType: "ai",
                    metadata: {
                        version: pending,
                        previousVersion: state.liveConfigVersion ?? 0,
                        precision: run.precision,
                        recall: run.recall,
                    },
                },
                { session: txn },
            );
        });
    }

    public async saveSettings(
        actorId: string,
        input: SaveAiSettingsInput,
        session?: ClientSession,
    ): Promise<AiSnapshot> {
        return this.inTransaction(session, async (txn) => {
            const existing = await AiSettingsModel.findOne({ singleton: "settings" })
                .session(txn)
                .exec();
            if ((existing?.version ?? 0) !== input.version)
                throw new VersionConflictError("Version conflict");

            const next = {
                dailyTokenBudget: input.dailyTokenBudget ?? existing?.dailyTokenBudget ?? 0,
                perCallTokenCap: input.perCallTokenCap ?? existing?.perCallTokenCap ?? 8000,
            };
            const changedFields = (Object.keys(next) as (keyof typeof next)[]).filter(
                (key) => next[key] !== (existing?.[key] ?? (key === "dailyTokenBudget" ? 0 : 8000)),
            );
            if (existing && changedFields.length === 0) {
                throw new PreconditionFailedError("Nothing changed, so there is nothing to save.");
            }

            const values = {
                ...next,
                updatedBy: new Types.ObjectId(actorId),
                updatedAt: new Date(),
            };
            if (!existing) {
                try {
                    await AiSettingsModel.create(
                        [{ singleton: "settings", ...values, version: 1 }],
                        { session: txn },
                    );
                } catch (error) {
                    if (duplicateKey(error)) throw new VersionConflictError("Version conflict");
                    throw error;
                }
            } else {
                const updated = await AiSettingsModel.findOneAndUpdate(
                    { singleton: "settings", version: input.version },
                    { $set: values, $inc: { version: 1 } },
                    { session: txn, returnDocument: "after" },
                ).exec();
                if (!updated) throw new VersionConflictError("Version conflict");
            }
            await this.audit.record(
                {
                    event: "ai.settings_updated",
                    actorId,
                    targetType: "ai",
                    metadata: {
                        changedFields,
                        fromVersion: input.version,
                        version: input.version + 1,
                    },
                },
                { session: txn },
            );
        });
    }

    public async addGoldenCase(
        actorId: string,
        input: CreateGoldenCaseInput,
        session?: ClientSession,
    ): Promise<GoldenCasesPage> {
        const run = async (txn: ClientSession): Promise<void> => {
            const latest = await AiGoldenCaseModel.findOne()
                .sort({ number: -1 })
                .session(txn)
                .exec();
            const number = (latest?.number ?? 0) + 1;
            try {
                await AiGoldenCaseModel.create(
                    [
                        {
                            number,
                            title: input.title,
                            language: input.language,
                            brief: input.brief,
                            expectedFeatures: [...new Set(input.expectedFeatures)],
                            createdBy: new Types.ObjectId(actorId),
                            createdAt: new Date(),
                        },
                    ],
                    { session: txn },
                );
            } catch (error) {
                if (duplicateKey(error)) {
                    throw new ConflictError(
                        "Another case was added at the same moment. Try again.",
                    );
                }
                throw error;
            }
            await this.audit.record(
                { event: "ai.golden_case_added", actorId, targetType: "ai", metadata: { number } },
                { session: txn },
            );
        };
        if (session) {
            await run(session);
            // Read inside the caller's transaction: the new row is not committed yet.
            return this.goldenCases({ limit: 100 }, session);
        }
        await withTransaction(run);
        return this.goldenCases({ limit: 100 });
    }

    public async archiveGoldenCase(
        actorId: string,
        caseId: string,
        session?: ClientSession,
    ): Promise<void> {
        if (!Types.ObjectId.isValid(caseId))
            throw new InvalidIdError("That is not a valid case id.");
        const run = async (txn: ClientSession): Promise<void> => {
            const row = await AiGoldenCaseModel.findById(caseId).session(txn).exec();
            if (!row) throw new NotFoundError("That golden-set case does not exist.");
            if (row.archivedAt !== null) return; // already archived: the repeat is the same outcome
            row.archivedAt = new Date();
            await row.save({ session: txn });
            await this.audit.record(
                {
                    event: "ai.golden_case_archived",
                    actorId,
                    targetType: "ai",
                    metadata: { number: row.number },
                },
                { session: txn },
            );
        };
        if (session) await run(session);
        else await withTransaction(run);
    }
}

export const aiService = new AiService();
