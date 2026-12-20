import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { Types, type ClientSession } from "mongoose";
import {
    staffNotificationProducer,
    type StaffNotificationProducer,
} from "@modules/notifications/staff-notification.producer.js";
import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { outboxService, type OutboxService } from "@shared/outbox/outbox.service.js";
import {
    ConflictError,
    InvalidIdError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
    VersionConflictError,
} from "@shared/errors/app.error.js";
import { MediaModel } from "@modules/media/models/media.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { AgencyPortfolioItemModel } from "@modules/profile/models/portfolio-item.model.js";
import {
    verification_checks,
    type VerificationCheckKey,
    type VerificationCheckState,
    type VerificationStatus,
} from "@modules/profile/models/client-profile.model.js";
import { resolveAgencyActor, resolveAgencyWriter } from "@modules/profile/services/agency-scope.js";
import {
    VerificationApplicationModel,
    type VerificationApplicationDoc,
} from "@modules/verification/models/verification-application.model.js";
import {
    open_vetting_statuses,
    proven_min_completed_projects,
    verification_min_verified_references,
    reapply_window_ms,
    verification_document_limit,
    verification_reference_limit,
    type VettingDecision,
    type VettingStatus,
    vettingStatusLabel,
} from "@modules/verification/verification.constants.js";
import type {
    AddVerificationReferenceInput,
    AttachVerificationDocumentInput,
    ReviewVerificationDocumentInput,
    SetReferenceStatusInput,
    SetVerificationChecksInput,
    VerificationApplicationView,
    VerificationDecisionInput,
} from "@modules/verification/verification.schemas.js";

/**
 * The vetting state machine (M8-T03), implementing X-AUTH-03 as answered in N-VET-01.
 *
 * Rules that are decisions, not taste:
 * - **Q2**: an agency holds at most one **open** application (`new`/`review`/`more`). The database enforces
 *   that too, so two concurrent attaches cannot both win.
 * - **Q3**: reapplying after a rejection writes a **new** row. A decided row is never edited; only the
 *   profile mirror is rewritten, and that is derived data.
 * - **Q4**: `suspend` is `rejected` + tier `listed` + a mandatory reason + a `suspended` flag. It sets no
 *   reapply date, so `submit`/`attach` keep refusing until a human clears the flag.
 * - **Q5**: `proven` is computed at approval from verified references and the completed-project count, and
 *   both are snapshotted on the row so the decision stays explainable afterwards.
 * - **Q9 (as re-read by N-VET-02, approved 2026-12-15)**: applying needs a saved agency profile, one
 *   portfolio entry and one document — nothing else. Evidence comes first, so attaching the first document
 *   is what opens the application and a submission can never be empty. References stay staff-entered
 *   (N-PROF-01 Q6, unchanged) and gate the `refs` check, which is what keeps references mandatory for
 *   Verified and Proven without asking an agency for something it may not write.
 * - **X-AUTH-03 note (6)**: every number comes from `verification.constants.ts`, never from a literal here.
 *
 * Writes run in `withTransaction` and audit inside the same transaction (AUDIT-01), using the seven event
 * names approved in N-VET-01 Q7.
 */
export class VerificationApplicationService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly notices: StaffNotificationProducer = staffNotificationProducer,
        private readonly outbox: OutboxService = outboxService,
    ) {}

    /** The application the agency is currently bound by: the open one, else the most recent decision. */
    public async currentFor(agencyUserId: string): Promise<VerificationApplicationDoc | null> {
        return VerificationApplicationModel.findOne({ agencyUserId: toId(agencyUserId, "agency") })
            .sort({ createdAt: -1 })
            .exec();
    }

    /** The agency's own view of its current (or most recent) application, including documents and review notes. */
    public async forAgency(
        userId: string,
        roles: readonly string[],
    ): Promise<VerificationApplicationView | null> {
        const actor = await resolveAgencyActor(userId, roles);
        const doc = await this.currentFor(actor.agencyUserId.toString());
        return doc ? toApplicationView(doc) : null;
    }

    public async byId(applicationId: string): Promise<VerificationApplicationDoc> {
        const doc = await VerificationApplicationModel.findById(
            toId(applicationId, "application"),
        ).exec();
        if (!doc) throw new NotFoundError("That verification application does not exist.");
        return doc;
    }

    /**
     * Mark the application ready for review.
     *
     * Evidence comes first by design (N-VET-01 Q9): the first document attach opens the application, so
     * `submit` is the agency saying "that is everything", and the analyst's first check edit moves it to
     * `review` (contract §5).
     */
    public async submit(
        userId: string,
        roles: readonly string[],
    ): Promise<VerificationApplicationView> {
        const actor = await resolveAgencyWriter(userId, roles);
        const agencyUserId = actor.agencyUserId;

        const profile = await AgencyProfileModel.findOne({ userId: agencyUserId }).exec();
        if (!profile) {
            throw new PreconditionFailedError(
                "Save your agency profile before applying for verification.",
            );
        }
        const portfolio = await AgencyPortfolioItemModel.countDocuments({ agencyUserId }).exec();
        if (portfolio < 1) {
            throw new PreconditionFailedError(
                "Add at least one portfolio entry before applying for verification.",
            );
        }

        const open = await this.openApplicationFor(agencyUserId);
        if (!open) {
            await this.assertMayStart(agencyUserId);
            throw new PreconditionFailedError(
                "Attach at least one document before applying for verification.",
            );
        }
        if (open.documents.length < 1) {
            throw new PreconditionFailedError(
                "Attach at least one document before applying for verification.",
            );
        }
        if (open.status === "review") {
            throw new ConflictError("Your application is already being reviewed.");
        }
        return this.markSubmitted(open, actor.agencyUserId);
    }

    /** Attach a document; the file must be active and owned (X-FILE-02), and it opens the application. */
    public async attachDocument(
        userId: string,
        roles: readonly string[],
        input: AttachVerificationDocumentInput,
    ): Promise<VerificationApplicationView> {
        const actor = await resolveAgencyWriter(userId, roles);
        const agencyUserId = actor.agencyUserId;
        const application =
            (await this.openApplicationFor(agencyUserId)) ??
            (await this.startApplication(agencyUserId, actor.agencyUserId));

        if (application.documents.length >= verification_document_limit) {
            throw new ValidationError([
                {
                    field: "mediaId",
                    message: `An application holds at most ${verification_document_limit} documents.`,
                },
            ]);
        }
        const mediaId = toId(input.mediaId, "media");
        const media = await MediaModel.findOne({
            _id: mediaId,
            ownerId: agencyUserId,
            status: "active",
            scope: "verification",
        }).exec();
        if (!media) {
            // Ownership is part of the query, so someone else's file is indistinguishable from a bad id.
            throw new NotFoundError("That file does not exist.");
        }
        if (application.documents.some((doc) => doc.mediaId.equals(mediaId))) {
            throw new ConflictError("That document is already attached.");
        }

        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await VerificationApplicationModel.findOneAndUpdate(
                { _id: application._id, version: application.version },
                {
                    $push: {
                        documents: {
                            mediaId,
                            ...(input.caption ? { caption: input.caption } : {}),
                            addedBy: actor.agencyUserId,
                            addedAt: new Date(),
                        },
                    },
                    $inc: { version: 1 },
                },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.document_added",
                    actorId: actor.agencyUserId,
                    targetType: "user",
                    targetId: agencyUserId,
                    metadata: { documentId: mediaId.toString(), version: doc.version },
                },
                { session },
            );
            await this.syncMirror(doc, session);
            return doc;
        });

        return toApplicationView(updated);
    }

    /** Detach a document. Allowed only while the application is still open. */
    public async removeDocument(
        userId: string,
        roles: readonly string[],
        mediaId: string,
    ): Promise<VerificationApplicationView> {
        const actor = await resolveAgencyWriter(userId, roles);
        const agencyUserId = actor.agencyUserId;
        const application = await this.openApplicationFor(agencyUserId);
        if (!application) {
            throw new PreconditionFailedError("You have no application in progress.");
        }
        const id = toId(mediaId, "media");
        if (!application.documents.some((doc) => doc.mediaId.equals(id))) {
            throw new NotFoundError("That document is not attached to your application.");
        }

        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await VerificationApplicationModel.findOneAndUpdate(
                { _id: application._id, version: application.version },
                { $pull: { documents: { mediaId: id } }, $inc: { version: 1 } },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.document_removed",
                    actorId: actor.agencyUserId,
                    targetType: "user",
                    targetId: agencyUserId,
                    metadata: { documentId: id.toString(), version: doc.version },
                },
                { session },
            );
            await this.syncMirror(doc, session);
            return doc;
        });

        return toApplicationView(updated);
    }

    /** Staff: add a client reference (N-PROF-01 Q6 keeps references staff-owned). */
    public async addReference(
        applicationId: string,
        actorId: string,
        input: AddVerificationReferenceInput,
    ): Promise<VerificationApplicationView> {
        const application = await this.byId(applicationId);
        assertOpen(application);
        if (application.references.length >= verification_reference_limit) {
            throw new ValidationError([
                {
                    field: "name",
                    message: `An application holds at most ${verification_reference_limit} references.`,
                },
            ]);
        }

        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await VerificationApplicationModel.findOneAndUpdate(
                { _id: application._id, version: application.version },
                {
                    $push: {
                        references: {
                            name: input.name,
                            ...(input.company ? { company: input.company } : {}),
                            ...(input.note ? { note: input.note } : {}),
                            status: "pending",
                            addedAt: new Date(),
                        },
                    },
                    $inc: { version: 1 },
                },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.check_changed",
                    actorId,
                    targetType: "user",
                    targetId: application.agencyUserId,
                    metadata: {
                        changedFields: ["references"],
                        fromStatus: application.status,
                        toStatus: doc.status,
                        version: doc.version,
                    },
                },
                { session },
            );
            return doc;
        });

        return toApplicationView(updated);
    }

    /**
     * Staff: accept or reject one attached document (M8-T04). Rejecting needs a reason, because the agency
     * sees it and will re-upload; accepting records who took responsibility for it and when.
     */
    public async reviewDocument(
        applicationId: string,
        actorId: string,
        input: ReviewVerificationDocumentInput,
    ): Promise<VerificationApplicationView> {
        const application = await this.byId(applicationId);
        assertOpen(application);
        const mediaId = toId(input.mediaId, "media");
        if (!application.documents.some((document) => document.mediaId.equals(mediaId))) {
            throw new NotFoundError("That document is not attached to this application.");
        }

        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await VerificationApplicationModel.findOneAndUpdate(
                // The array element condition is part of the filter: without it the positional `$` has
                // nothing to point at and the update silently matches nothing.
                { _id: application._id, version: input.version, "documents.mediaId": mediaId },
                {
                    $set: {
                        "documents.$.status": input.decision === "accept" ? "accepted" : "rejected",
                        "documents.$.reviewedBy": toId(actorId, "staff"),
                        "documents.$.reviewedAt": new Date(),
                        ...(input.note ? { "documents.$.reviewNote": input.note } : {}),
                    },
                    $inc: { version: 1 },
                },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.check_changed",
                    actorId,
                    targetType: "user",
                    targetId: application.agencyUserId,
                    metadata: {
                        changedFields: [`documents.${mediaId.toString()}`],
                        fromStatus: application.status,
                        toStatus: doc.status,
                        version: doc.version,
                    },
                },
                { session },
            );
            return doc;
        });

        return toApplicationView(updated);
    }

    /**
     * Staff: record what a reference call concluded (M8-T04). Only `verified` references count towards the
     * `refs` check and towards Proven (N-VET-01 Q5).
     */
    public async setReferenceStatus(
        applicationId: string,
        actorId: string,
        input: SetReferenceStatusInput,
    ): Promise<VerificationApplicationView> {
        const application = await this.byId(applicationId);
        assertOpen(application);
        if (input.index >= application.references.length) {
            throw new NotFoundError("That reference does not exist on this application.");
        }
        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await VerificationApplicationModel.findOneAndUpdate(
                { _id: application._id, version: input.version },
                {
                    $set: {
                        [`references.${input.index}.status`]: input.status,
                        ...(input.note !== undefined && {
                            [`references.${input.index}.note`]: input.note ?? undefined,
                        }),
                    },
                    $inc: { version: 1 },
                },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.check_changed",
                    actorId,
                    targetType: "user",
                    targetId: application.agencyUserId,
                    metadata: {
                        changedFields: [`references.${input.index}.status`],
                        fromStatus: application.status,
                        toStatus: doc.status,
                        version: doc.version,
                    },
                },
                { session },
            );
            return doc;
        });

        return toApplicationView(updated);
    }

    /** Staff: record check states. The first write moves `new`/`more` to `review` (contract §5). */
    public async setChecks(
        applicationId: string,
        actorId: string,
        input: SetVerificationChecksInput,
    ): Promise<VerificationApplicationView> {
        const application = await this.byId(applicationId);
        assertOpen(application);

        // X-AUTH-03 (1) calls this check "two past clients": it cannot be passed on one verified call, and a
        // staff member must not be able to assert it while the evidence says otherwise.
        if (input.checks.refs === 1) {
            const verified = application.references.filter(
                (reference) => reference.status === "verified",
            ).length;
            if (verified < verification_min_verified_references) {
                throw new ValidationError(
                    [
                        {
                            field: "checks.refs",
                            message: `Verify at least ${verification_min_verified_references} client references before passing this check (${verified} verified so far).`,
                        },
                    ],
                    `Verify at least ${verification_min_verified_references} client references before passing this check (${verified} verified so far).`,
                );
            }
        }

        const changed = Object.keys(input.checks) as VerificationCheckKey[];
        const by = toId(actorId, "staff");
        const at = new Date();
        // Built key by key from the constant list: a spread of a mongoose subdocument carries its internal
        // bookkeeping, and `$set` then stores something the schema does not recognise.
        const checks = Object.fromEntries(
            verification_checks.map((key) => [key, application.checks[key] ?? 0]),
        ) as Record<VerificationCheckKey, VerificationCheckState>;
        const checkMeta: Partial<
            Record<
                VerificationCheckKey,
                { state: VerificationCheckState; by: Types.ObjectId; at: Date }
            >
        > = Object.fromEntries(
            verification_checks
                .filter((key) => application.checkMeta?.[key])
                .map((key) => {
                    const meta = application.checkMeta[key] as {
                        state: VerificationCheckState;
                        by?: Types.ObjectId;
                        at?: Date;
                    };
                    return [
                        key,
                        {
                            state: meta.state,
                            ...(meta.by && { by: meta.by }),
                            ...(meta.at && { at: meta.at }),
                        },
                    ];
                }),
        );
        for (const key of changed) {
            const state = input.checks[key]!;
            checks[key] = state;
            checkMeta[key] = { state, by, at };
        }

        const toStatus: VettingStatus =
            application.status === "new" || application.status === "more"
                ? "review"
                : application.status;

        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await VerificationApplicationModel.findOneAndUpdate(
                { _id: application._id, version: application.version },
                {
                    $set: {
                        checks,
                        checkMeta,
                        status: toStatus,
                        ...(input.affiliated !== undefined && { affiliated: input.affiliated }),
                        ...(input.affiliationNote !== undefined && {
                            affiliationNote: input.affiliationNote ?? undefined,
                        }),
                    },
                    $inc: { version: 1 },
                },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.check_changed",
                    actorId,
                    targetType: "user",
                    targetId: application.agencyUserId,
                    metadata: {
                        changedFields: changed.map((key) => `checks.${key}`),
                        fromStatus: application.status,
                        toStatus: doc.status,
                        version: doc.version,
                    },
                },
                { session },
            );
            await this.syncMirror(doc, session);
            return doc;
        });

        return toApplicationView(updated);
    }

    /**
     * Staff: decide. `approve` requires all seven checks to have passed, so the tier cannot be granted on an
     * incomplete record; every other decision requires a reason (X-AUTH-03 (3)).
     */
    public async decide(
        applicationId: string,
        actorId: string,
        input: VerificationDecisionInput,
    ): Promise<VerificationApplicationView> {
        const application = await this.byId(applicationId);
        const decision: VettingDecision = input.decision;
        const reason = input.reason?.trim();

        if (decision !== "approve" && (!reason || reason.length < 5)) {
            throw new ValidationError([
                {
                    field: "reason",
                    message:
                        "Say why, in at least 5 characters. The agency sees this and it is audited.",
                },
            ]);
        }
        if (application.status === "rejected") {
            throw new ConflictError("That application has already been decided.");
        }
        if (application.status === "verified" && decision !== "reject") {
            throw new ConflictError("That application has already been approved.");
        }
        if (decision === "approve") {
            const outstanding = verification_checks.filter((key) => application.checks[key] !== 1);
            if (outstanding.length > 0) {
                throw new PreconditionFailedError(
                    `Every check must pass before approval. Still outstanding: ${outstanding.join(", ")}.`,
                );
            }
        }

        const completedProjects = await this.completedProjects(application.agencyUserId);
        const target = decisionTargetOf(application, decision, completedProjects);

        const updated = await withTransaction(async (session: ClientSession) => {
            const unset: Record<string, ""> = {};
            if (!target.reapplyEligibleAt) unset.reapplyEligibleAt = "";
            if (decision === "more") unset.decidedAt = "";

            const doc = await VerificationApplicationModel.findOneAndUpdate(
                { _id: application._id, version: input.version },
                {
                    $set: {
                        status: target.status,
                        tier: target.tier,
                        decidedBy: toId(actorId, "staff"),
                        ...(reason ? { decisionReason: reason } : {}),
                        suspended: target.suspended,
                        completedProjects,
                        ...(decision !== "more" && { decidedAt: new Date() }),
                        ...(target.reapplyEligibleAt
                            ? { reapplyEligibleAt: target.reapplyEligibleAt }
                            : {}),
                    },
                    ...(Object.keys(unset).length > 0 && { $unset: unset }),
                    $inc: { version: 1 },
                },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.decided",
                    actorId,
                    targetType: "user",
                    targetId: application.agencyUserId,
                    metadata: {
                        decision,
                        fromStatus: application.status,
                        toStatus: doc.status,
                        fromTier: application.tier,
                        toTier: doc.tier,
                        ...(reason ? { reason } : {}),
                        version: doc.version,
                    },
                },
                { session },
            );
            // M8-T07: the decision is a domain event in the same transaction. Delivery to the agency is in-app only
            // (X-NOT-01) and belongs to M12-T08; until a handler exists the row stays pending (ids only, no reason).
            await this.outbox.enqueue(
                {
                    aggregateType: "verification_application",
                    aggregateId: doc._id.toString(),
                    type: "verification.decided",
                    payload: {
                        agencyUserId: application.agencyUserId.toString(),
                        decision,
                        status: doc.status,
                        tier: doc.tier,
                    },
                    dedupeKey: `verification:${doc._id.toString()}:decided:v${doc.version}`,
                },
                { session },
            );
            await this.syncMirror(doc, session);
            return doc;
        });

        return toApplicationView(updated);
    }

    /**
     * Completed ScopeWise projects for one agency: projects it was hired for whose every milestone was approved
     * (the project then becomes `closed`, P10). Counted at decision time and stored on the application.
     */
    private async completedProjects(agencyUserId: Types.ObjectId): Promise<number> {
        return ProjectModel.countDocuments({ agencyId: agencyUserId, status: "closed" }).exec();
    }

    /** Guards shared by every path that could open a new application. */
    private async assertMayStart(agencyUserId: Types.ObjectId): Promise<void> {
        const latest = await VerificationApplicationModel.findOne({ agencyUserId })
            .sort({ createdAt: -1 })
            .exec();
        if (latest?.suspended) {
            throw new PreconditionFailedError(
                "Your verification is suspended. Contact ScopeWise support to reopen it.",
            );
        }
        if (latest?.status === "verified") {
            throw new ConflictError("Your agency is already verified.");
        }
        if (latest?.reapplyEligibleAt && latest.reapplyEligibleAt.getTime() > Date.now()) {
            throw new PreconditionFailedError(
                `You can apply again from ${latest.reapplyEligibleAt.toISOString().slice(0, 10)}, 90 days after the rejection (X-AUTH-03).`,
            );
        }
    }

    /**
     * Opens the application. Guarded by the same rules `submit` re-states, because a document attach is the
     * first half of an application and must not become a way around a suspension or the reapply window.
     */
    private async startApplication(
        agencyUserId: Types.ObjectId,
        actorId: string | Types.ObjectId,
    ): Promise<VerificationApplicationDoc> {
        await this.assertMayStart(agencyUserId);

        const created = await withTransaction(async (session: ClientSession) => {
            const row = await VerificationApplicationModel.create({
                agencyUserId,
                status: "new",
                tier: "listed",
                checks: Object.fromEntries(verification_checks.map((key) => [key, 0])) as Record<
                    VerificationCheckKey,
                    VerificationCheckState
                >,
                checkMeta: {},
                documents: [],
                references: [],
                version: 1,
                submittedAt: new Date(),
                createdAt: new Date(),
                updatedAt: new Date(),
            });
            await this.audit.record(
                {
                    event: "verification.applied",
                    actorId,
                    targetType: "user",
                    targetId: agencyUserId,
                    metadata: {
                        version: row.version,
                        fromStatus: "not_started",
                        toStatus: row.status,
                        documents: 0,
                    },
                },
                { session },
            );
            await this.syncMirror(row, session);
            return row;
        });
        return created;
    }

    /** `new`/`more` → ready for review; a resubmission returns to `review` because review had started. */
    private async markSubmitted(
        application: VerificationApplicationDoc,
        actorId: string | Types.ObjectId,
    ): Promise<VerificationApplicationView> {
        const from = application.status;
        const updated = await withTransaction(async (session: ClientSession) => {
            const doc = await VerificationApplicationModel.findOneAndUpdate(
                { _id: application._id, version: application.version },
                {
                    $set: {
                        status: from === "more" ? "review" : "new",
                        submittedAt: new Date(),
                    },
                    $inc: { version: 1 },
                },
                { returnDocument: "after", session },
            ).exec();
            if (!doc) throw staleVersion();
            await this.audit.record(
                {
                    event: "verification.applied",
                    actorId,
                    targetType: "user",
                    targetId: application.agencyUserId,
                    metadata: {
                        version: doc.version,
                        fromStatus: from,
                        toStatus: doc.status,
                        documents: doc.documents.length,
                    },
                },
                { session },
            );
            // N-NOT-02: the vetting team hears about it in the same transaction as the submission.
            await this.notices.applicationReceived(
                {
                    applicationId: doc._id.toString(),
                    version: doc.version,
                    resubmitted: from === "more",
                },
                session,
            );
            await this.syncMirror(doc, session);
            return doc;
        });

        return toApplicationView(updated);
    }

    private async openApplicationFor(
        agencyUserId: Types.ObjectId,
    ): Promise<VerificationApplicationDoc | null> {
        return VerificationApplicationModel.findOne({
            agencyUserId,
            status: { $in: open_vetting_statuses },
        }).exec();
    }

    /**
     * Keeps `profile.verification` a mirror of the current application (M7-T07 exposes it, so it must never
     * become a second source of truth). The two vocabularies are mapped here and nowhere else.
     */
    private async syncMirror(
        application: VerificationApplicationDoc,
        session: ClientSession,
    ): Promise<void> {
        await AgencyProfileModel.updateOne(
            { userId: application.agencyUserId },
            {
                $set: {
                    verification: {
                        status: mirrorStatus(application.status),
                        tier: application.tier,
                        checks: { ...application.checks },
                        ...(application.submittedAt && { submittedAt: application.submittedAt }),
                        ...(application.decidedAt && { reviewedAt: application.decidedAt }),
                        ...(application.decidedBy && { reviewedBy: application.decidedBy }),
                        applicationId: application._id,
                        ...(application.decisionReason && {
                            decisionReason: application.decisionReason,
                        }),
                        ...(application.reapplyEligibleAt && {
                            reapplyEligibleAt: application.reapplyEligibleAt,
                        }),
                        suspended: application.suspended ?? false,
                    },
                },
            },
            { session },
        ).exec();
    }
}

interface DecisionTarget {
    readonly status: VettingStatus;
    readonly tier: "listed" | "verified" | "proven";
    readonly suspended: boolean;
    readonly reapplyEligibleAt?: Date;
}

const decisionTargetOf = (
    application: VerificationApplicationDoc,
    decision: VettingDecision,
    completedProjects: number,
): DecisionTarget => {
    if (decision === "approve") {
        const proven =
            application.references.length > 0 &&
            application.references.every((reference) => reference.status === "verified") &&
            completedProjects >= proven_min_completed_projects;
        return { status: "verified", tier: proven ? "proven" : "verified", suspended: false };
    }
    if (decision === "more") {
        return { status: "more", tier: "listed", suspended: false };
    }
    if (decision === "suspend") {
        // N-VET-01 Q4: not a timed rejection — no reapply date until a human clears the flag.
        return { status: "rejected", tier: "listed", suspended: true };
    }
    return {
        status: "rejected",
        tier: "listed",
        suspended: false,
        reapplyEligibleAt: new Date(Date.now() + reapply_window_ms),
    };
};

/**
 * The one place the two vocabularies meet: the application's five statuses (X-AUTH-03) and the profile
 * mirror's six (M7-T07, which the web and admin already read).
 */
export const mirrorStatus = (status: VettingStatus): VerificationStatus => {
    switch (status) {
        case "new":
            return "submitted";
        case "review":
            return "in_review";
        case "more":
            return "more_info";
        case "verified":
            return "verified";
        case "rejected":
            return "rejected";
    }
};

const assertOpen = (application: VerificationApplicationDoc): void => {
    if (!open_vetting_statuses.includes(application.status as "new")) {
        throw new ConflictError(
            "That application has been decided. Reapplying creates a new one (N-VET-01 Q3).",
        );
    }
};

const staleVersion = (): VersionConflictError =>
    new VersionConflictError("This application changed since you loaded it. Reload and try again.");

const toId = (value: string, label: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) {
        throw new InvalidIdError(`${label} is not a valid id`);
    }
    return new Types.ObjectId(value);
};

const documentStatusLabels: Readonly<Record<string, string>> = {
    pending: "Awaiting review",
    accepted: "Accepted",
    rejected: "Not accepted",
};

const referenceLabels: Readonly<Record<string, string>> = {
    pending: "Not contacted",
    verified: "Verified",
    unreachable: "Unreachable",
};

export const toApplicationView = (
    doc: VerificationApplicationDoc,
): VerificationApplicationView => ({
    id: doc._id.toString(),
    status: doc.status,
    statusLabel: vettingStatusLabel(doc.status),
    tier: doc.tier,
    version: doc.version,
    checks: verification_checks.map((key) => {
        const meta = doc.checkMeta?.[key];
        const state = doc.checks[key] ?? 0;
        return {
            key,
            label: key,
            state,
            stateLabel: state === 1 ? "Complete" : state === 2 ? "In review" : "Not started",
            by: meta?.by?.toString() ?? null,
            at: meta?.at?.toISOString() ?? null,
        };
    }),
    documents: doc.documents.map((document) => ({
        mediaId: document.mediaId.toString(),
        caption: document.caption ?? null,
        addedAt: document.addedAt.toISOString(),
        status: document.status ?? "pending",
        statusLabel: documentStatusLabels[document.status ?? "pending"] ?? "Awaiting review",
        reviewNote: document.reviewNote ?? null,
        reviewedAt: document.reviewedAt?.toISOString() ?? null,
    })),
    references: doc.references.map((reference) => ({
        name: reference.name,
        company: reference.company ?? null,
        status: reference.status,
        statusLabel: referenceLabels[reference.status] ?? reference.status,
        note: reference.note ?? null,
    })),
    affiliated: doc.affiliated ?? null,
    affiliationNote: doc.affiliationNote ?? null,
    decisionReason: doc.decisionReason ?? null,
    suspended: doc.suspended ?? false,
    reapplyEligibleAt: doc.reapplyEligibleAt?.toISOString() ?? null,
    completedProjects: doc.completedProjects ?? null,
    submittedAt: doc.submittedAt?.toISOString() ?? null,
    decidedAt: doc.decidedAt?.toISOString() ?? null,
});

export const verificationApplicationService = new VerificationApplicationService();
