import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { BadRequestError, NotFoundError, ValidationError } from "@shared/errors/app.error.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { consultation_price_from } from "@modules/crm/crm.constants.js";
import type { BookConsultationInput, ConsultationOutcomeInput } from "@modules/crm/crm.schemas.js";
import { CrmLeadModel } from "@modules/crm/models/crm-lead.model.js";
import { ConsultationModel, type ConsultationDoc } from "@modules/crm/models/consultation.model.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";

const id = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new BadRequestError("That is not a valid id.");
    return new Types.ObjectId(value);
};

export class ConsultationService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async snapshot(session?: ClientSession) {
        const s = session ?? null;
        const [rows, staff, leads] = await Promise.all([
            ConsultationModel.find().sort({ startsAt: 1 }).limit(500).session(s).exec(),
            StaffModel.find({ status: "active", role: { $in: ["analyst", "admin"] } })
                .sort({ name: 1 })
                .session(s)
                .exec(),
            CrmLeadModel.find({ kind: "client", open: true })
                .sort({ name: 1 })
                .limit(500)
                .session(s)
                .exec(),
        ]);
        const byLead = new Map(
            (
                await CrmLeadModel.find({ _id: { $in: rows.map((row) => row.leadId) } })
                    .session(s)
                    .exec()
            ).map((lead) => [lead._id.toString(), lead]),
        );
        return {
            consultations: rows.map((row) => {
                const lead = byLead.get(row.leadId.toString());
                return {
                    id: row._id.toString(),
                    leadId: row.leadId.toString(),
                    startsAt: row.startsAt.toISOString(),
                    channel: row.channel,
                    ownerId: row.ownerId.toString(),
                    status: row.status,
                    questions: row.questions,
                    answered: row.answered,
                    outcomeNote: row.outcomeNote,
                    project: lead?.project ?? "",
                    client: lead?.name ?? "Unknown",
                    company: lead?.company ?? "",
                };
            }),
            analysts: staff.map((member) => ({
                id: member._id.toString(),
                name: member.name ?? member.email,
            })),
            clients: leads.map((lead) => ({
                id: lead._id.toString(),
                name: lead.name,
                company: lead.company,
                project: lead.project,
            })),
            rules: { priceFrom: consultation_price_from },
        };
    }

    public async book(actorId: string, input: BookConsultationInput, session: ClientSession) {
        const startsAt = new Date(input.startsAt);
        if (startsAt.getTime() <= Date.now()) {
            throw new ValidationError(
                [{ field: "startsAt", message: "Pick a time in the future." }],
                "Pick a time in the future.",
            );
        }
        const lead = await CrmLeadModel.findOne({ _id: id(input.leadId), kind: "client" })
            .session(session)
            .exec();
        if (!lead) throw new NotFoundError("That client lead does not exist.");
        await this.assertOwner(input.ownerId, session);

        const now = new Date();
        const [row] = await ConsultationModel.create(
            [
                {
                    leadId: lead._id,
                    startsAt,
                    channel: input.channel,
                    ownerId: id(input.ownerId),
                    questions: input.questions,
                    bookedBy: id(actorId),
                    createdAt: now,
                },
            ],
            { session },
        );
        if (!row) throw new Error("Consultation was not created");
        await CrmLeadModel.updateOne(
            { _id: lead._id },
            {
                $set: { lastActivityAt: now },
                $push: {
                    timeline: {
                        $each: [
                            {
                                _id: new Types.ObjectId(),
                                tone: "b",
                                title: `Consultation booked (${input.channel})`,
                                detail: startsAt.toISOString(),
                                at: now,
                            },
                        ],
                        $slice: -200,
                    },
                },
            },
            { session },
        );
        await this.audit.record(
            {
                event: "consultation.booked",
                actorId,
                targetType: "consultation",
                targetId: row._id.toString(),
                metadata: { channel: input.channel, questions: input.questions.length },
            },
            { session },
        );
        return this.snapshot(session);
    }

    public async reassign(
        actorId: string,
        consultationId: string,
        ownerId: string,
        session: ClientSession,
    ) {
        const row = await this.load(consultationId, session);
        if (row.status === "done") {
            throw new ValidationError(
                [{ field: "ownerId", message: "A completed consultation cannot be reassigned." }],
                "A completed consultation cannot be reassigned.",
            );
        }
        await this.assertOwner(ownerId, session);
        await ConsultationModel.updateOne(
            { _id: row._id },
            { $set: { ownerId: id(ownerId) } },
            { session },
        );
        await this.audit.record(
            {
                event: "consultation.reassigned",
                actorId,
                targetType: "consultation",
                targetId: row._id.toString(),
                metadata: {},
            },
            { session },
        );
        return this.snapshot(session);
    }

    /** N-ADM-06: the assigned analyst, or an admin, logs the outcome. */
    public async logOutcome(
        actor: { id: string; role: StaffRole },
        consultationId: string,
        input: ConsultationOutcomeInput,
        session: ClientSession,
    ) {
        const row = await this.load(consultationId, session);
        if (actor.role !== "admin" && row.ownerId.toString() !== actor.id) {
            // 404, not 403: a staff member who is not assigned should not learn that the call exists.
            throw new NotFoundError("That consultation does not exist.");
        }
        if (row.status === "done") {
            throw new ValidationError(
                [{ field: "answered", message: "The outcome was already logged." }],
                "The outcome was already logged.",
            );
        }
        const bad = input.answered.find((index) => index >= row.questions.length);
        if (bad !== undefined) {
            throw new ValidationError(
                [{ field: "answered", message: `There is no question ${bad + 1}.` }],
                "Unknown question.",
            );
        }
        const now = new Date();
        await ConsultationModel.updateOne(
            { _id: row._id },
            {
                $set: {
                    status: "done",
                    answered: [...new Set(input.answered)].sort((a, b) => a - b),
                    outcomeNote: input.note || null,
                    completedAt: now,
                },
            },
            { session },
        );
        await CrmLeadModel.updateOne(
            { _id: row.leadId },
            {
                $set: { lastActivityAt: now },
                $push: {
                    timeline: {
                        $each: [
                            {
                                _id: new Types.ObjectId(),
                                tone: "g",
                                title: "Consultation completed",
                                detail: `${new Set(input.answered).size} of ${row.questions.length} questions answered`,
                                at: now,
                            },
                        ],
                        $slice: -200,
                    },
                },
            },
            { session },
        );
        await this.audit.record(
            {
                event: "consultation.outcome_logged",
                actorId: actor.id,
                targetType: "consultation",
                targetId: row._id.toString(),
                metadata: {
                    answered: new Set(input.answered).size,
                    questions: row.questions.length,
                },
            },
            { session },
        );
        return this.snapshot(session);
    }

    private async assertOwner(ownerId: string, session: ClientSession): Promise<void> {
        const owner = await StaffModel.findOne({
            _id: id(ownerId),
            status: "active",
            role: { $in: ["analyst", "admin"] },
        })
            .session(session)
            .exec();
        if (!owner) {
            throw new ValidationError(
                [{ field: "ownerId", message: "Pick an active analyst." }],
                "Pick an active analyst.",
            );
        }
    }

    private async load(consultationId: string, session: ClientSession): Promise<ConsultationDoc> {
        const row = await ConsultationModel.findById(id(consultationId)).session(session).exec();
        if (!row) throw new NotFoundError("That consultation does not exist.");
        return row;
    }
}

export const consultationService = new ConsultationService();
