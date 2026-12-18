import { createHash } from "node:crypto";
import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { ConflictError, ValidationError } from "@shared/errors/app.error.js";
import type { EstimateCoefficients } from "@modules/estimate/estimate.constants.js";
import {
    coefficientsFromRules,
    default_estimate_rules,
    estimate_rule_keys,
    estimate_rule_labels,
    estimate_rule_limits,
    ruleProblems,
    type EstimateRules,
} from "@modules/estimate/estimate-rules.constants.js";
import type {
    PublishEstimateRulesInput,
    SaveEstimateRulesInput,
} from "@modules/estimate/estimate-rules.schemas.js";
import {
    EstimateRulesDraftModel,
    type EstimateRulesDraftDoc,
} from "@modules/estimate/models/estimate-rules-draft.model.js";
import {
    EstimateRulesVersionModel,
    type EstimateRulesVersionDoc,
} from "@modules/estimate/models/estimate-rules-version.model.js";

/**
 * The estimation rules (N-EST-03): one draft, immutable numbered versions, and a built-in version 1 made of the
 * launch coefficients. The engine reads `current()` and every snapshot stores the version it was priced with, so
 * changing a rule never changes an estimate that was already issued.
 */

/** A sole admin waits this long after the last save before publishing their own draft (P12). */
export const estimate_rules_self_publish_wait_ms = 24 * 3_600_000;

const checksumOf = (rules: EstimateRules): string =>
    createHash("sha256")
        .update(JSON.stringify(estimate_rule_keys.map((key) => [key, rules[key]])))
        .digest("hex");

const plain = (source: unknown): EstimateRules => {
    const raw =
        typeof (source as { toObject?: unknown })?.toObject === "function"
            ? (source as { toObject: () => Record<string, number> }).toObject()
            : ((source ?? {}) as Record<string, number>);
    return Object.fromEntries(
        estimate_rule_keys.map((key) => [key, Number(raw[key] ?? default_estimate_rules[key])]),
    ) as unknown as EstimateRules;
};

const builtIn = () => ({
    version: 1,
    rules: default_estimate_rules,
    checksum: checksumOf(default_estimate_rules),
    note: "Built-in launch values",
    builtIn: true,
    draftedBy: null,
    publishedBy: null,
    publishedAt: null,
});

const toEntry = (row: EstimateRulesVersionDoc) => ({
    version: row.version,
    rules: plain(row.rules),
    checksum: row.checksum,
    note: row.note,
    builtIn: false,
    draftedBy: row.draftedBy.toString(),
    publishedBy: row.publishedBy.toString(),
    publishedAt: row.publishedAt.toISOString(),
});

const toDraft = (row: EstimateRulesDraftDoc | null) =>
    row
        ? {
              rules: plain(row.rules),
              version: row.version,
              isSet: true,
              updatedBy: row.updatedBy.toString(),
              updatedAt: row.updatedAt.toISOString(),
          }
        : {
              rules: default_estimate_rules,
              version: 0,
              isSet: false,
              updatedBy: null,
              updatedAt: null,
          };

export class EstimateRulesService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async snapshot() {
        const [draftRow, rows] = await Promise.all([
            EstimateRulesDraftModel.findOne({ singleton: "draft" }).exec(),
            EstimateRulesVersionModel.find().sort({ version: -1 }).limit(50).exec(),
        ]);
        const history = [...rows.map(toEntry), builtIn()];
        const published = history[0]!;
        const draft = toDraft(draftRow);
        return {
            draft,
            published,
            history,
            hasUnpublishedChanges: draft.isSet && checksumOf(draft.rules) !== published.checksum,
            limits: Object.fromEntries(
                estimate_rule_keys.map((key) => [key, estimate_rule_limits[key]]),
            ),
            labels: { ...estimate_rule_labels },
        };
    }

    /** What the engine uses: the newest published version, or the built-in launch values. */
    public async current(): Promise<{ version: number; coefficients: EstimateCoefficients }> {
        const row = await EstimateRulesVersionModel.findOne().sort({ version: -1 }).exec();
        return row
            ? { version: row.version, coefficients: coefficientsFromRules(plain(row.rules)) }
            : { version: 1, coefficients: coefficientsFromRules(default_estimate_rules) };
    }

    /** Save the changed rules. `version: 0` creates the draft from the published values; otherwise compare-and-set. */
    public async save(actorId: string, input: SaveEstimateRulesInput) {
        const actor = new Types.ObjectId(actorId);
        const existing = await EstimateRulesDraftModel.findOne({ singleton: "draft" }).exec();
        const base = existing ? plain(existing.rules) : (await this.snapshot()).published.rules;
        const next = { ...base, ...input.rules } as EstimateRules;
        const problems = ruleProblems(next);
        if (problems.length > 0)
            throw new ValidationError(problems, "Some rules are out of range.");

        if (!existing) {
            if (input.version !== 0) {
                throw new ConflictError("There is no saved draft yet. Reload and save again.");
            }
            let created;
            try {
                created = await EstimateRulesDraftModel.create({
                    singleton: "draft",
                    rules: next,
                    version: 1,
                    updatedBy: actor,
                    updatedAt: new Date(),
                });
            } catch (error) {
                if ((error as { code?: number }).code === 11000) {
                    throw new ConflictError("Someone else saved the rules first. Reload.");
                }
                throw error;
            }
            await this.recordSave(actorId, created._id, created.version, 0, input);
            return toDraft(created);
        }

        const updated = await EstimateRulesDraftModel.findOneAndUpdate(
            { singleton: "draft", version: input.version },
            {
                $set: { rules: next, updatedBy: actor, updatedAt: new Date() },
                $inc: { version: 1 },
            },
            { returnDocument: "after" },
        ).exec();
        if (!updated) {
            throw new ConflictError(
                "Someone else changed the rules. Reload to get the latest version.",
                {
                    errors: [
                        {
                            field: "version",
                            message: `The current version is ${existing.version}.`,
                        },
                    ],
                },
            );
        }
        await this.recordSave(actorId, updated._id, updated.version, input.version, input);
        return toDraft(updated);
    }

    /** R-05: a different admin from the one who last saved the draft publishes it. */
    public async publish(actorId: string, input: PublishEstimateRulesInput) {
        const draft = await EstimateRulesDraftModel.findOne({ singleton: "draft" }).exec();
        if (!draft) {
            throw new ValidationError([
                { field: "draft", message: "Save the rules before publishing them." },
            ]);
        }
        // N-EST-03 / P12: a different admin publishes. The one exception is a sole active admin, who may publish
        // their own draft once it is a day old; that is recorded as a self-publish.
        let selfPublished = false;
        if (draft.updatedBy.toString() === actorId) {
            const admins = await StaffModel.countDocuments({
                role: "admin",
                status: "active",
            }).exec();
            if (admins > 1) {
                throw new ConflictError(
                    "A second admin must publish these rules: the person who saved the draft cannot publish it.",
                );
            }
            const readyAt = draft.updatedAt.getTime() + estimate_rules_self_publish_wait_ms;
            if (Date.now() < readyAt) {
                const hours = Math.ceil((readyAt - Date.now()) / 3_600_000);
                throw new ConflictError(
                    `You are the only admin, so you can publish your own draft 24 hours after saving it. About ${hours} hour${hours === 1 ? "" : "s"} to go.`,
                );
            }
            selfPublished = true;
        }
        const rules = plain(draft.rules);
        const problems = ruleProblems(rules);
        if (problems.length > 0)
            throw new ValidationError(problems, "Some rules are out of range.");
        const checksum = checksumOf(rules);
        const latest = await EstimateRulesVersionModel.findOne().sort({ version: -1 }).exec();
        const currentChecksum = latest?.checksum ?? builtIn().checksum;
        if (checksum === currentChecksum) {
            throw new ConflictError(
                "The draft is the same as the published rules. Nothing to publish.",
            );
        }
        let created;
        try {
            created = await EstimateRulesVersionModel.create({
                version: Math.max(latest?.version ?? 1, 1) + 1,
                rules,
                checksum,
                note: input.note ?? null,
                draftedBy: draft.updatedBy,
                publishedBy: new Types.ObjectId(actorId),
                publishedAt: new Date(),
            });
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError(
                    "Someone published at the same moment. Reload to see the new version.",
                );
            }
            throw error;
        }
        await this.audit.record({
            event: "estimate_rules.published",
            actorId,
            targetType: "estimate_rules",
            targetId: created._id.toString(),
            metadata: { version: created.version, checksum, selfPublished },
        });
        return toEntry(created);
    }

    private async recordSave(
        actorId: string,
        id: Types.ObjectId,
        version: number,
        fromVersion: number,
        input: SaveEstimateRulesInput,
    ): Promise<void> {
        await this.audit.record({
            event: "estimate_rules.draft_saved",
            actorId,
            targetType: "estimate_rules",
            targetId: id.toString(),
            metadata: { version, fromVersion, changed: Object.keys(input.rules).sort().join(",") },
        });
    }
}

export const estimateRulesService = new EstimateRulesService();
