import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, NotFoundError, PreconditionFailedError } from "@shared/errors/app.error.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { LegalPageModel } from "@modules/settings/models/legal-page.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { AgreementModel, type AgreementDoc } from "@modules/delivery/models/agreement.model.js";
import {
    agreementChecksum,
    renderAgreement,
    type AgreementContent,
} from "@modules/delivery/services/agreement-document.js";
import { recordActivity } from "@modules/delivery/services/activity.js";
import { loadNames } from "@modules/delivery/services/names.js";
import { taskService } from "@modules/delivery/services/task.service.js";
import type { AgreementStage, Party } from "@modules/delivery/delivery.constants.js";

const oid = (value: string, what = "That project"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

/** The published terms-of-service version, or null while none is published (the owner's legal text is R9). */
const currentTermsVersion = async (session: ClientSession): Promise<number | null> => {
    const page = await LegalPageModel.findOne({ page: "terms" })
        .select({ history: { $slice: -1 } })
        .session(session)
        .lean()
        .exec();
    return page?.history[0]?.version ?? null;
};

/** The stage a version is at, derived from what has been recorded on it. A new version starts again at `draft`. */
export const stageOf = (doc: AgreementDoc | null): AgreementStage => {
    if (!doc) return "required";
    if (doc.lockedAt) return "locked";
    if (doc.acceptedByClient && doc.acceptedByAgency) return "acknowledged";
    if (doc.acceptedByClient || doc.acceptedByAgency) return "signed";
    if (doc.readByClientAt && doc.readByAgencyAt) return "reviewed";
    return "draft";
};

/**
 * The service agreement between a project's client and its hired agency (R4-02, D7, DEL-01). One versioned document
 * per project: version 1 when the client accepts the plan, the next version when an approved change request moves
 * the scope on. Nothing here moves money; the lock is the fact a funding step waits for (R6).
 */
export class AgreementService {
    constructor(private readonly audit: AuditService = auditService) {}

    /** Writes the next version from the accepted plan. Called by the plan acceptance and by an approved change. */
    public async createVersion(
        projectId: string,
        session: ClientSession,
    ): Promise<{ version: number; checksum: string }> {
        const project = await ProjectModel.findById(oid(projectId)).session(session).lean().exec();
        if (!project?.agencyId) throw new NotFoundError("That project does not exist.");
        const won = await BidModel.findOne({ projectId: project._id, status: "won" })
            .session(session)
            .lean()
            .exec();
        if (!won) throw new ConflictError("There is no winning bid for this project.");
        const milestones = await MilestoneModel.find({ projectId: project._id })
            .sort({ number: 1 })
            .session(session)
            .lean()
            .exec();
        if (milestones.length === 0)
            throw new PreconditionFailedError(
                "There is no milestone plan to write an agreement from.",
            );
        const names = await loadNames([project.clientId], [project.agencyId], session);
        const content: AgreementContent = {
            project: project.title,
            client: names.user(project.clientId),
            agency: names.agency(project.agencyId),
            scopeVersion: project.scopeVersion,
            amountMinor: milestones.reduce((sum, m) => sum + m.amountMinor, 0),
            milestones: milestones.map((m) => ({
                number: m.number,
                scope: m.scope,
                amountMinor: m.amountMinor,
            })),
            termsVersion: await currentTermsVersion(session),
        };
        const last = await AgreementModel.findOne({ projectId: project._id })
            .sort({ version: -1 })
            .select({ version: 1 })
            .session(session)
            .lean()
            .exec();
        const version = (last?.version ?? 0) + 1;
        const checksum = agreementChecksum(content);
        await AgreementModel.create(
            [
                {
                    projectId: project._id,
                    version,
                    scopeVersion: project.scopeVersion,
                    text: renderAgreement(content, version, new Date().toISOString()),
                    checksum,
                },
            ],
            { session },
        );
        await this.audit.record(
            {
                event: "delivery.agreement_version_created",
                targetType: "agreement",
                targetId: project._id,
                metadata: { version, scopeVersion: project.scopeVersion, checksum },
            },
            { session },
        );
        await recordActivity(session, {
            projectId: project._id,
            actor: "system",
            kind: "agreement_created",
            text: `Agreement version ${version} was written from the accepted plan.`,
        });
        return { version, checksum };
    }

    /**
     * The agreement as one party sees it: the current version, its stage, both sides' records, and this caller's own
     * acceptance in full. The other party's accepting address is never sent — it is kept for the record and staff.
     */
    public async view(userId: string, projectId: string) {
        const project = await ProjectModel.findById(oid(projectId)).lean().exec();
        const clientSide = project?.clientId.toString() === userId;
        if (!project || (!clientSide && project.agencyId?.toString() !== userId)) {
            throw new NotFoundError("That project does not exist.");
        }
        const party: Party = clientSide ? "client" : "agency";
        const doc = await this.current(project._id);
        const side = (which: Party) => {
            const readAt = which === "client" ? doc?.readByClientAt : doc?.readByAgencyAt;
            const accepted = which === "client" ? doc?.acceptedByClient : doc?.acceptedByAgency;
            return {
                readAt: readAt?.toISOString() ?? null,
                acceptedAt: accepted?.acceptedAt.toISOString() ?? null,
                acceptedVersion: accepted?.version ?? null,
                ...(which === party ? { ip: accepted?.ip ?? null } : {}),
            };
        };
        return {
            project: project.title,
            party,
            version: doc?.version ?? 0,
            stage: stageOf(doc),
            text: doc?.text ?? null,
            checksum: doc?.checksum ?? null,
            createdAt: doc?.createdAt.toISOString() ?? null,
            lockedAt: doc?.lockedAt?.toISOString() ?? null,
            lockedBy: doc?.lockedBy ?? null,
            you: side(party),
            them: side(party === "client" ? "agency" : "client"),
        };
    }

    /** Opening the agreement is recorded once per side and per version; it is what the `reviewed` stage reads. */
    public async markRead(
        userId: string,
        projectId: string,
        session: ClientSession,
    ): Promise<void> {
        const { project, party } = await this.partyOf(userId, projectId, session);
        const doc = await this.current(project._id, session);
        if (!doc) throw new NotFoundError("This project has no agreement yet.");
        const field = party === "client" ? "readByClientAt" : "readByAgencyAt";
        if (doc[field]) return;
        await AgreementModel.updateOne(
            { _id: doc._id, [field]: null },
            { $set: { [field]: new Date() } },
            { session },
        ).exec();
    }

    /** One side's click-to-accept, with the time and the address it came from (D7). Accepting twice changes nothing. */
    public async accept(
        userId: string,
        projectId: string,
        ip: string,
        session: ClientSession,
    ): Promise<void> {
        const { project, party } = await this.partyOf(userId, projectId, session);
        const doc = await this.current(project._id, session);
        if (!doc) throw new NotFoundError("This project has no agreement yet.");
        const field = party === "client" ? "acceptedByClient" : "acceptedByAgency";
        if (doc[field]) return;
        const accepted = {
            userId: new Types.ObjectId(userId),
            acceptedAt: new Date(),
            ip,
            version: doc.version,
        };
        const res = await AgreementModel.updateOne(
            { _id: doc._id, [field]: null },
            { $set: { [field]: accepted } },
            { session },
        ).exec();
        if (res.matchedCount === 0) return;
        await this.audit.record(
            {
                event: "delivery.agreement_accepted",
                actorId: userId,
                targetType: "agreement",
                targetId: doc._id,
                metadata: { party, version: doc.version },
            },
            { session },
        );
        const other = party === "client" ? project.agencyId : project.clientId;
        const both = party === "client" ? doc.acceptedByAgency : doc.acceptedByClient;
        await recordActivity(session, {
            projectId: project._id,
            actor: party,
            kind: "agreement_accepted",
            text: `The ${party} accepted agreement version ${doc.version}.`,
        });
        if (other) {
            await queueNotice(
                {
                    userId: other.toString(),
                    kind: "market.agreement_accepted",
                    title: both
                        ? `Both parties accepted agreement version ${doc.version}`
                        : `The ${party} accepted the agreement`,
                    subtitle: both
                        ? "Confirm the lock to switch the payment steps on."
                        : `Open agreement version ${doc.version} and accept it.`,
                    key: `agreement:${doc._id.toString()}:accepted:${party}`,
                },
                session,
            );
        }
    }

    /**
     * Freezes the current version (the sixth stage of DEL-01). Only a version both parties accepted can be locked,
     * because the lock is what a funding step will wait for. Either party may confirm it; a second confirmation
     * changes nothing.
     */
    public async lock(userId: string, projectId: string, session: ClientSession): Promise<void> {
        const { project, party } = await this.partyOf(userId, projectId, session);
        const doc = await this.current(project._id, session);
        if (!doc) throw new NotFoundError("This project has no agreement yet.");
        if (doc.lockedAt) return;
        if (!doc.acceptedByClient || !doc.acceptedByAgency) {
            throw new PreconditionFailedError(
                "Both parties have to accept this agreement before it can be locked.",
            );
        }
        const res = await AgreementModel.updateOne(
            { _id: doc._id, lockedAt: null },
            { $set: { lockedAt: new Date(), lockedBy: party } },
            { session },
        ).exec();
        if (res.matchedCount === 0) return;
        await this.audit.record(
            {
                event: "delivery.agreement_locked",
                actorId: userId,
                targetType: "agreement",
                targetId: doc._id,
                metadata: { version: doc.version, checksum: doc.checksum, by: party },
            },
            { session },
        );
        await recordActivity(session, {
            projectId: project._id,
            actor: party,
            kind: "agreement_locked",
            text: `Agreement version ${doc.version} was locked.`,
        });
        // The two sides settle five things before work starts, so the lock writes the kickoff checklist (R4-04).
        await taskService.writeKickoff(project._id.toString(), session);
        const other = party === "client" ? project.agencyId : project.clientId;
        if (other) {
            await queueNotice(
                {
                    userId: other.toString(),
                    kind: "market.agreement_locked",
                    title: "The agreement is locked",
                    subtitle: `Version ${doc.version} is agreed. Delivery can go ahead.`,
                    key: `agreement:${doc._id.toString()}:locked`,
                },
                session,
            );
        }
    }

    /** Whether the project's current agreement version is locked; a funding step reads this (R6). */
    public async isLocked(projectId: string, session?: ClientSession): Promise<boolean> {
        const doc = await this.current(oid(projectId), session);
        return Boolean(doc?.lockedAt);
    }

    private async current(
        projectId: Types.ObjectId,
        session?: ClientSession,
    ): Promise<AgreementDoc | null> {
        return AgreementModel.findOne({ projectId })
            .sort({ version: -1 })
            .session(session ?? null)
            .lean()
            .exec();
    }

    private async partyOf(userId: string, projectId: string, session: ClientSession) {
        const project = await ProjectModel.findById(oid(projectId)).session(session).lean().exec();
        const clientSide = project?.clientId.toString() === userId;
        if (!project || (!clientSide && project.agencyId?.toString() !== userId)) {
            throw new NotFoundError("That project does not exist.");
        }
        const party: Party = clientSide ? "client" : "agency";
        return { project, party };
    }
}

export const agreementService = new AgreementService();
