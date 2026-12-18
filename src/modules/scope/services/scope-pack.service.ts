import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { withTransaction } from "@shared/database/transaction.js";
import {
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
} from "@shared/errors/app.error.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { BriefScopeModel } from "@modules/scope/models/brief-scope.model.js";
import {
    ScopePackModel,
    packChecksum,
    packLabel,
    type ScopePackDoc,
} from "@modules/scope/models/scope-pack.model.js";
import type { ScopeFeature, ScopeItem, ScopeOpenQuestion } from "@modules/scope/scope.derive.js";

/**
 * Scope Pack versions and lock (M9-T10, EST-06, RQ-04).
 *
 * The rules are the prototype's, made server-side:
 *  - Confirming creates a **locked, numbered** pack (`v01`) from the scope currently derived for the brief. The
 *    project URL calls `confirm`, and the pack row is a snapshot — it never changes afterwards.
 *  - **A change creates a new version**: confirming again with different answers writes `v02` and marks `v01`
 *    `superseded`. Confirming with nothing changed is a 412, not a duplicate version (a click is not a change).
 *  - The answers are the same ones the customer saw: the pack snapshots the stored derived scope row, so what is
 *    locked is what the confirmation screen showed.
 *
 * Locking is a transaction (supersede + insert + audit), and a partial unique index guarantees at most one
 * `locked` pack per brief even if two confirms race.
 */
export class ScopePackService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async current(userId: string, briefId: string) {
        const brief = await this.ownedBrief(userId, briefId);
        const [locked, latest, scopeRow] = await Promise.all([
            ScopePackModel.findOne({ briefId: brief._id, status: "locked" }).exec(),
            ScopePackModel.findOne({ briefId: brief._id }).sort({ number: -1 }).exec(),
            BriefScopeModel.findOne({ briefId: brief._id }).exec(),
        ]);

        // Nothing locked yet, or the derived scope no longer matches the locked pack. (`undefined` when no
        // pack exists, which is never equal to a checksum — so the comparison covers both cases.)
        const derivedChecksum = scopeRow
            ? packChecksum({
                  answers: { ...(scopeRow.answers ?? {}) },
                  items: scopeRow.items,
                  features: scopeRow.features,
                  openQuestions: scopeRow.openQuestions,
              })
            : null;
        const pendingChange = derivedChecksum !== null && derivedChecksum !== locked?.checksum;

        return {
            current: locked ? this.toView(locked) : null,
            latestNumber: latest?.number ?? 0,
            nextNumber: (latest?.number ?? 0) + 1,
            pendingChange,
        };
    }

    public async versions(userId: string, briefId: string) {
        const brief = await this.ownedBrief(userId, briefId);
        const rows = await ScopePackModel.find({ briefId: brief._id })
            .sort({ number: -1 })
            .limit(50)
            .exec();

        return {
            versions: rows.map((row) => ({
                number: row.number,
                label: packLabel(row.number),
                status: row.status,
                itemCount: row.items.length,
                featureCount: row.features.length,
                openQuestionCount: row.openQuestions.length,
                checksum: row.checksum,
                lockedAt: row.lockedAt.toISOString(),
                supersededAt: row.supersededAt?.toISOString() ?? null,
            })),
        };
    }

    public async version(userId: string, briefId: string, number: number) {
        const brief = await this.ownedBrief(userId, briefId);
        const row = await ScopePackModel.findOne({ briefId: brief._id, number }).exec();
        if (!row) throw new NotFoundError(`Scope Pack v${number} was not found.`);
        return this.toView(row);
    }

    /**
     * Confirm the derived scope and lock the next version. Runs in the caller's transaction when one is open
     * (the idempotent route passes its session), or its own otherwise.
     */
    public async confirm(
        userId: string,
        briefId: string,
        options: { session?: ClientSession } = {},
    ) {
        const brief = await this.ownedBrief(userId, briefId);
        const work = async (session: ClientSession) => {
            const scopeRow = await BriefScopeModel.findOne({ briefId: brief._id })
                .session(session)
                .exec();
            if (!scopeRow || scopeRow.features.length === 0) {
                throw new PreconditionFailedError(
                    "There is no scope to lock yet. Answer the questions first.",
                );
            }

            const answers: Record<string, string> = { ...(scopeRow.answers ?? {}) };
            const items: ScopeItem[] = scopeRow.items.map((item) => ({
                itemId: item.itemId,
                featureKey: item.featureKey ?? null,
                name: item.name,
                status: item.status,
                questionId: item.questionId,
                note: item.note ?? null,
                mvp: item.mvp,
            }));
            const features: ScopeFeature[] = scopeRow.features.map((feature) => ({
                key: feature.key,
                mvp: feature.mvp,
            }));
            const openQuestions: ScopeOpenQuestion[] = scopeRow.openQuestions.map((question) => ({
                questionId: question.questionId,
                text: question.text,
            }));
            const checksum = packChecksum({ answers, items, features, openQuestions });

            const latest = await ScopePackModel.findOne({ briefId: brief._id })
                .sort({ number: -1 })
                .session(session)
                .exec();
            if (latest?.checksum === checksum) {
                throw new PreconditionFailedError(
                    `Nothing has changed since Scope Pack ${packLabel(latest.number)} was locked.`,
                );
            }

            const now = new Date();
            if (latest?.status === "locked") {
                await ScopePackModel.updateOne(
                    { _id: latest._id, status: "locked" },
                    { $set: { status: "superseded", supersededAt: now } },
                    { session },
                ).exec();
            }

            const number = (latest?.number ?? 0) + 1;
            const created = await ScopePackModel.create(
                [
                    {
                        briefId: brief._id,
                        number,
                        status: "locked",
                        answers,
                        items,
                        features,
                        openQuestions,
                        checksum,
                        lockedAt: now,
                        supersededAt: null,
                        createdAt: now,
                    },
                ],
                { session },
            );
            const row = created[0] as unknown as ScopePackDoc;

            await this.audit.record(
                {
                    event: "scope_pack.locked",
                    actorId: userId,
                    targetType: "user",
                    targetId: userId,
                    metadata: {
                        briefId: brief._id.toString(),
                        number,
                        items: items.length,
                        features: features.length,
                        openQuestions: openQuestions.length,
                        supersedes: latest?.number ?? null,
                    },
                },
                { session },
            );

            return this.toView(row);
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

    private toView(row: ScopePackDoc) {
        return {
            briefId: row.briefId.toString(),
            number: row.number,
            label: packLabel(row.number),
            status: row.status,
            answers: { ...(row.answers ?? {}) },
            scope: {
                items: row.items.map((item) => ({
                    itemId: item.itemId,
                    featureKey: item.featureKey ?? null,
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
            },
            checksum: row.checksum,
            lockedAt: row.lockedAt.toISOString(),
            supersededAt: row.supersededAt?.toISOString() ?? null,
        };
    }
}

export const scopePackService = new ScopePackService();
