import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { libraryService, type LibraryService } from "@modules/library/services/library.service.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { BriefScopeModel, type BriefScopeDoc } from "@modules/scope/models/brief-scope.model.js";
import { deriveScope, type DerivedScope } from "@modules/scope/scope.derive.js";
import {
    isQuestionId,
    questionById,
    visibleQuestions,
    type QuestionDefinition,
    type QuestionId,
} from "@modules/scope/questions.js";
import type { SaveAnswersInput } from "@modules/scope/scope.schemas.js";

/**
 * Questions, answers and scope derivation (M9-T09).
 *
 * One rule drives the whole module: **the scope always comes from the answers stored beside it**. Saving answers
 * derives the scope in the same write, so there is no state where the items say one thing and the answers another.
 *
 * The answers belong to a **draft** brief: once a brief is submitted the scope is what the customer agreed to, so
 * changing it is a 412 rather than an edit. Feature names are read from the published library (never the draft),
 * and a feature the library has no row for still appears in the scope under its prototype label — visible as a
 * gap instead of silently disappearing.
 */
export class ScopeService {
    constructor(
        private readonly library: Pick<LibraryService, "publishedFeatures"> = libraryService,
        private readonly audit: AuditService = auditService,
    ) {}

    public async questionsFor(
        userId: string,
        briefId: string,
    ): Promise<{ questions: readonly QuestionDefinition[] }> {
        const row = await this.ownedRow(userId, briefId);
        return { questions: visibleQuestions(row?.answers ?? {}) };
    }

    public async getScope(userId: string, briefId: string) {
        const brief = await this.ownedBrief(userId, briefId);
        const row = await BriefScopeModel.findOne({ briefId: brief._id }).exec();
        return this.toView(brief._id.toString(), row);
    }

    public async saveAnswers(userId: string, briefId: string, input: SaveAnswersInput) {
        const brief = await this.ownedBrief(userId, briefId);
        if (brief.status !== "draft") {
            throw new PreconditionFailedError(
                "This brief has been submitted. Start a new brief to change the scope.",
            );
        }

        // Every answer must be a real question with a real option — a typo must not become a stored answer.
        const errors = Object.entries(input.answers).flatMap(([id, value]) => {
            if (!isQuestionId(id))
                return [{ field: `answers.${id}`, message: "Unknown question." }];
            const question = questionById(id);
            return question.options.includes(value)
                ? []
                : [
                      {
                          field: `answers.${id}`,
                          message: `"${value}" is not an option for this question.`,
                      },
                  ];
        });
        if (errors.length > 0) throw new ValidationError(errors);

        // Only visible questions are kept: an answer to a question that does not apply (a `seller` answer on a
        // SaaS project) would otherwise sit in the record and look like a decision.
        const answers = Object.fromEntries(
            Object.entries(input.answers).filter(([id]) => {
                const question = questionById(id as QuestionId);
                return question.when === undefined || input.answers.type === question.when;
            }),
        );

        const names = await this.libraryNames();
        const scope = deriveScope({ answers, names });
        const now = new Date();
        const briefObjectId = brief._id;

        const existing = await BriefScopeModel.findOne({ briefId: briefObjectId }).exec();
        if (!existing) {
            if (input.version !== 0) {
                throw new ConflictError(
                    "No answers have been saved for this brief yet. Reload and try again.",
                );
            }
            const created = await BriefScopeModel.create({
                briefId: briefObjectId,
                answers,
                version: 1,
                items: [...scope.items],
                features: [...scope.features],
                openQuestions: [...scope.openQuestions],
                derivedAt: now,
                updatedAt: now,
            });
            await this.record(userId, briefObjectId, created);
            return this.toView(briefObjectId.toString(), created);
        }

        const updated = await BriefScopeModel.findOneAndUpdate(
            { briefId: briefObjectId, version: input.version },
            {
                $set: {
                    answers,
                    items: [...scope.items],
                    features: [...scope.features],
                    openQuestions: [...scope.openQuestions],
                    derivedAt: now,
                    updatedAt: now,
                },
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();
        if (!updated) {
            throw new ConflictError(
                "Someone else changed these answers. Reload to get the latest version.",
            );
        }

        await this.record(userId, briefObjectId, updated);
        return this.toView(briefObjectId.toString(), updated);
    }

    /** Cascade for DS-11's retention row: a deleted or purged draft brief takes its scope row with it. */
    public async deleteForBrief(
        briefId: Types.ObjectId,
        options: { session?: ClientSession } = {},
    ): Promise<void> {
        await BriefScopeModel.deleteOne(
            { briefId },
            options.session ? { session: options.session } : {},
        ).exec();
    }

    private async record(
        userId: string,
        briefId: Types.ObjectId,
        row: BriefScopeDoc,
    ): Promise<void> {
        await this.audit.record({
            event: "scope.derived",
            actorId: userId,
            targetType: "user",
            targetId: userId,
            metadata: {
                briefId: briefId.toString(),
                version: row.version,
                items: row.items.length,
                openQuestions: row.openQuestions.length,
            },
        });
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

    private async ownedRow(userId: string, briefId: string) {
        const brief = await this.ownedBrief(userId, briefId);
        return BriefScopeModel.findOne({ briefId: brief._id }).exec();
    }

    /** Feature names from the **published** library, so a scope item shows what staff last published. */
    private async libraryNames(): Promise<Record<string, string>> {
        const published = await this.library.publishedFeatures();
        if (!published) return {};
        return Object.fromEntries(published.features.map((feature) => [feature.key, feature.name]));
    }

    private toView(briefId: string, row: BriefScopeDoc | null) {
        const answers: Record<string, string> = row ? { ...(row.answers ?? {}) } : {};
        // Plain objects, not Mongoose subdocuments: the API response should not depend on the driver's wrappers.
        const scope: DerivedScope = row
            ? {
                  items: row.items.map((item) => ({
                      itemId: item.itemId,
                      featureKey: item.featureKey,
                      name: item.name,
                      status: item.status,
                      questionId: item.questionId,
                      note: item.note ?? null,
                      mvp: item.mvp,
                  })),
                  features: row.features.map((feature) => ({ key: feature.key, mvp: feature.mvp })),
                  openQuestions: row.openQuestions.map((question) => ({
                      questionId: question.questionId,
                      text: question.text,
                  })),
              }
            : deriveScope({ answers: {} });

        return {
            briefId,
            version: row?.version ?? 0,
            answers,
            scope,
            derivedAt: (row?.derivedAt ?? new Date(0)).toISOString(),
            // Only what is still unanswered: an answered question is visible in the scope, not pending again.
            nextQuestions: visibleQuestions(answers)
                .filter((question) => answers[question.id] === undefined)
                .map((question) => ({
                    id: question.id,
                    title: question.title,
                    options: [...question.options],
                })),
        };
    }
}

export const scopeService = new ScopeService();
