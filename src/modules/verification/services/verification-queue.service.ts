import { Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import {
    ConflictError,
    NotFoundError,
    ValidationError,
    VersionConflictError,
} from "@shared/errors/app.error.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import {
    verification_checks,
    type VerificationCheckKey,
} from "@modules/profile/models/client-profile.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { VerificationNoteModel } from "@modules/verification/models/verification-note.model.js";
import {
    VerificationRuleModel,
    defaultModeOf,
} from "@modules/verification/models/verification-rule.model.js";
import {
    eligibility_keys,
    type EligibilityKey,
    type EligibilityMode,
    type VettingStatus,
    vettingStatusLabel,
} from "@modules/verification/verification.constants.js";
import {
    toApplicationView,
    verificationApplicationService,
    type VerificationApplicationService,
} from "@modules/verification/services/verification-application.service.js";
import type {
    SetEligibilityRuleInput,
    VerificationDetail,
    VerificationNoteView,
    VerificationQueueItem,
    VerificationQueueQuery,
} from "@modules/verification/verification.staff.schemas.js";

/**
 * The staff queue, notes and eligibility rules (M8-T05).
 *
 * Kept apart from `VerificationApplicationService` on purpose: that service owns the state machine and knows
 * nothing about who is looking, while everything here is staff triage — reading a page of applications,
 * leaving a note, and setting the six eligibility rules X-AUTH-03 (4) puts under staff control.
 *
 * Paging, cursor format and the one-extra-row trick come from the Review Queue, so both admin screens behave
 * the same way instead of each inventing a page contract.
 */
export class VerificationQueueService {
    constructor(
        private readonly applications: VerificationApplicationService,
        private readonly audit: AuditService = auditService,
    ) {}

    public async list(query: VerificationQueueQuery): Promise<{
        readonly items: readonly VerificationQueueItem[];
        readonly meta: {
            readonly limit: number;
            readonly hasNext: boolean;
            readonly cursor: string | null;
        };
        readonly staff: readonly { id: string; name: string }[];
    }> {
        const conditions: Record<string, unknown>[] = [];
        if (query.status) conditions.push({ status: query.status });
        if (query.tier) conditions.push({ tier: query.tier });

        // The agency's name lives on the profile, so a search resolves to a set of agency ids first. It is
        // capped: a queue filter is a triage tool, not an export.
        if (query.q) {
            const matches = await AgencyProfileModel.find({
                agencyName: { $regex: escapeRegex(query.q), $options: "i" },
            })
                .select({ userId: 1 })
                .limit(200)
                .exec();
            conditions.push({ agencyUserId: { $in: matches.map((row) => row.userId) } });
        }

        if (query.cursor) {
            const decoded = decodeCursor(query.cursor, ["at", "id"] as const);
            conditions.push(
                seekCondition({
                    field: "createdAt",
                    direction: query.order,
                    value: new Date(String(decoded.at)),
                    id: new Types.ObjectId(String(decoded.id)),
                }),
            );
        }

        const order = query.order === "asc" ? 1 : -1;
        const rows = await VerificationApplicationModel.find(
            conditions.length > 0 ? { $and: conditions } : {},
        )
            .sort({ createdAt: order, _id: order })
            .limit(query.limit + 1)
            .exec();

        const page = rows.slice(0, query.limit);
        const hasNext = rows.length > query.limit;
        const last = page[page.length - 1];
        const profiles = await AgencyProfileModel.find({
            userId: { $in: page.map((row) => row.agencyUserId) },
        })
            .select({ userId: 1, agencyName: 1, city: 1 })
            .exec();
        const byAgency = new Map(profiles.map((profile) => [profile.userId.toString(), profile]));
        // The assignee picker only needs who can work a queue: active staff, named.
        const members = await StaffModel.find({ status: "active" })
            .sort({ name: 1 })
            .select({ name: 1, email: 1 })
            .lean()
            .exec();

        return {
            staff: members.map((member) => ({
                id: member._id.toString(),
                name: member.name ?? member.email,
            })),
            items: page.map((row) => {
                const profile = byAgency.get(row.agencyUserId.toString());
                const completed = verification_checks.filter((key) => row.checks[key] === 1).length;
                return {
                    id: row._id.toString(),
                    status: row.status,
                    statusLabel: vettingStatusLabel(row.status),
                    tier: row.tier,
                    version: row.version,
                    agencyName: profile?.agencyName ?? null,
                    city: profile?.city ?? null,
                    checks: verification_checks.map((key) => checkView(row, key)),
                    completed,
                    total: verification_checks.length,
                    documents: row.documents.length,
                    references: row.references.length,
                    submittedAt: row.submittedAt?.toISOString() ?? null,
                    decidedAt: row.decidedAt?.toISOString() ?? null,
                    suspended: row.suspended ?? false,
                    assigneeId: row.assigneeStaffId?.toString() ?? null,
                };
            }),
            meta: {
                limit: query.limit,
                hasNext,
                cursor:
                    hasNext && last
                        ? encodeCursor({
                              at: last.createdAt.toISOString(),
                              id: last._id.toString(),
                          })
                        : null,
            },
        };
    }

    public async detail(applicationId: string): Promise<VerificationDetail> {
        const application = await this.applications.byId(applicationId);
        const [profile, notes] = await Promise.all([
            AgencyProfileModel.findOne({ userId: application.agencyUserId })
                .select({ agencyName: 1, minimumProjectMinor: 1 })
                .exec(),
            VerificationNoteModel.find({ applicationId: application._id })
                .sort({ createdAt: -1 })
                .limit(20)
                .exec(),
        ]);
        const views = notes.map(toNoteView);
        return {
            ...toApplicationView(application),
            agencyUserId: application.agencyUserId.toString(),
            agencyName: profile?.agencyName ?? null,
            minimumProjectMinor: profile?.minimumProjectMinor ?? null,
            notes: views,
            latestNote: views[0] ?? null,
            assigneeId: application.assigneeStaffId?.toString() ?? null,
        };
    }

    public async summary(): Promise<Record<VettingStatus | "suspended", number>> {
        const grouped = await VerificationApplicationModel.aggregate<{
            _id: VettingStatus;
            count: number;
        }>([{ $group: { _id: "$status", count: { $sum: 1 } } }]).exec();
        const suspended = await VerificationApplicationModel.countDocuments({
            suspended: true,
        }).exec();

        const counts: Record<VettingStatus | "suspended", number> = {
            new: 0,
            review: 0,
            more: 0,
            verified: 0,
            rejected: 0,
            suspended,
        };
        for (const row of grouped) counts[row._id] = row.count;
        return counts;
    }

    /** Append-only: a note records what an analyst saw at the time, so nothing edits it afterwards. */
    public async addNote(
        applicationId: string,
        actorId: string,
        text: string,
    ): Promise<VerificationNoteView> {
        const application = await this.applications.byId(applicationId);
        if (text.trim().length < 2) {
            throw new ValidationError([{ field: "text", message: "Write the note." }]);
        }
        const note = await VerificationNoteModel.create({
            applicationId: application._id,
            agencyUserId: application.agencyUserId,
            authorId: new Types.ObjectId(actorId),
            text,
            createdAt: new Date(),
        });
        await this.audit.record({
            event: "verification.note_added",
            actorId,
            targetType: "user",
            targetId: application.agencyUserId,
            metadata: { version: application.version },
        });
        return toNoteView(note);
    }

    /**
     * Takes an open application for a staff member or hands it on; null clears the assignee. A decided
     * application is a record and is not reassigned. Compare-and-set on version, so two analysts cannot
     * silently overwrite each other's assignment.
     */
    public async assign(
        applicationId: string,
        assigneeId: string | null,
        actorId: string,
    ): Promise<VerificationDetail> {
        const application = await this.applications.byId(applicationId);
        if (application.status === "verified" || application.status === "rejected") {
            throw new ConflictError("A decided application cannot be reassigned.");
        }
        let assignee: Types.ObjectId | null = null;
        if (assigneeId !== null) {
            if (!Types.ObjectId.isValid(assigneeId)) {
                throw new NotFoundError("That staff member does not exist.");
            }
            const staff = await StaffModel.findOne({
                _id: new Types.ObjectId(assigneeId),
                status: "active",
            })
                .select({ _id: 1 })
                .lean()
                .exec();
            if (!staff) throw new NotFoundError("That staff member does not exist.");
            assignee = staff._id;
        }
        const from = application.assigneeStaffId?.toString() ?? null;
        const res = await VerificationApplicationModel.updateOne(
            { _id: application._id, version: application.version },
            {
                $set: { assigneeStaffId: assignee, updatedAt: new Date() },
                $inc: { version: 1 },
            },
        ).exec();
        if (res.matchedCount === 0) {
            throw new ConflictError("That application changed. Reload it.");
        }
        await this.audit.record({
            event: "verification.assigned",
            actorId,
            targetType: "user",
            targetId: application.agencyUserId,
            metadata: {
                fromAssignee: from,
                toAssignee: assigneeId,
                version: application.version + 1,
            },
        });
        return this.detail(applicationId);
    }

    public async notes(applicationId: string): Promise<readonly VerificationNoteView[]> {
        const application = await this.applications.byId(applicationId);
        const rows = await VerificationNoteModel.find({ applicationId: application._id })
            .sort({ createdAt: -1 })
            .limit(50)
            .exec();
        return rows.map(toNoteView);
    }

    /**
     * The six rules, with the documented default filled in for keys nobody has changed. Reading never writes:
     * a GET that creates rows would be a policy change performed by an HTTP read.
     */
    public async rules(): Promise<{
        readonly rules: readonly {
            key: EligibilityKey;
            mode: EligibilityMode;
            version: number;
            updatedAt: string | null;
            isDefault: boolean;
        }[];
    }> {
        const rows = await VerificationRuleModel.find({ key: { $in: eligibility_keys } }).exec();
        const byKey = new Map(rows.map((row) => [row.key, row]));
        return {
            rules: eligibility_keys.map((key) => {
                const row = byKey.get(key);
                return {
                    key,
                    mode: row?.mode ?? defaultModeOf(key),
                    version: row?.version ?? 1,
                    updatedAt: row?.updatedAt.toISOString() ?? null,
                    isDefault: row === undefined,
                };
            }),
        };
    }

    /** X-AUTH-03 (4): a rule change is versioned and audited like any other staff decision. */
    public async setRule(
        key: EligibilityKey,
        actorId: string,
        input: SetEligibilityRuleInput,
    ): Promise<{ key: EligibilityKey; mode: EligibilityMode; version: number }> {
        const existing = await VerificationRuleModel.findOne({ key }).exec();
        const currentVersion = existing?.version ?? 1;
        if (input.version !== currentVersion) {
            throw new VersionConflictError(
                `This rule changed since you loaded it. Reload it (current version is ${currentVersion}).`,
            );
        }
        if (existing?.mode === input.mode) {
            return { key, mode: input.mode, version: currentVersion };
        }

        const updated = existing
            ? await VerificationRuleModel.findOneAndUpdate(
                  { key, version: currentVersion },
                  {
                      $set: {
                          mode: input.mode,
                          updatedBy: new Types.ObjectId(actorId),
                          updatedAt: new Date(),
                      },
                      $inc: { version: 1 },
                  },
                  { returnDocument: "after" },
              ).exec()
            : await VerificationRuleModel.create({
                  key,
                  mode: input.mode,
                  version: currentVersion + 1,
                  updatedBy: new Types.ObjectId(actorId),
                  updatedAt: new Date(),
              });

        if (!updated) {
            throw new VersionConflictError(
                "This rule changed while you were saving it. Reload and try again.",
            );
        }

        await this.audit.record({
            event: "verification.rule_changed",
            actorId,
            metadata: {
                key,
                fromMode: existing?.mode ?? defaultModeOf(key),
                toMode: updated.mode,
                version: updated.version,
            },
        });

        return { key, mode: updated.mode, version: updated.version };
    }
}

const toNoteView = (note: {
    _id: Types.ObjectId;
    authorId: Types.ObjectId;
    text: string;
    createdAt: Date;
}): VerificationNoteView => ({
    id: note._id.toString(),
    authorId: note.authorId.toString(),
    text: note.text,
    createdAt: note.createdAt.toISOString(),
});

const checkView = (
    row: { checks: Record<VerificationCheckKey, number>; checkMeta?: Record<string, unknown> },
    key: VerificationCheckKey,
) => {
    const meta = row.checkMeta?.[key] as { by?: Types.ObjectId; at?: Date } | undefined;
    const state = (row.checks[key] ?? 0) as 0 | 1 | 2;
    return {
        key,
        label: key,
        state,
        stateLabel: state === 1 ? "Complete" : state === 2 ? "In review" : "Not started",
        by: meta?.by?.toString() ?? null,
        at: meta?.at?.toISOString() ?? null,
    };
};

/** A search term is user input, so it is escaped before it reaches a regex. */
const escapeRegex = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

export const verificationQueueService = new VerificationQueueService(
    verificationApplicationService,
);
