import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    ConflictError,
    ForbiddenError,
    InvalidIdError,
    NotFoundError,
} from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { nudge_cooldown_ms, type Party } from "@modules/delivery/delivery.constants.js";
import { ChangeRequestModel } from "@modules/delivery/models/change-request.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { loadNames } from "@modules/delivery/services/names.js";

const oid = (value: string, what: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${what} is not a valid id.`);
    return new Types.ObjectId(value);
};

const resume = (cursor: string | undefined, field: string): Record<string, unknown> => {
    if (!cursor) return {};
    const c = decodeCursor(cursor, ["at", "id"] as const);
    return seekCondition({
        field,
        direction: "desc",
        value: new Date(String(c.at)),
        id: new Types.ObjectId(String(c.id)),
    });
};

/**
 * Change requests (D-01…D-03). Staff add internal notes and nudge; they never approve or reject. The other party
 * decides, through `decide`, which the customer screen will call (not a route yet).
 */
export class ChangeRequestService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async snapshot(session?: ClientSession, cursor?: string) {
        const sx = session ?? null;
        const found = await ChangeRequestModel.find(resume(cursor, "createdAt"))
            .sort({ createdAt: -1, _id: -1 })
            .limit(201)
            .session(sx)
            .lean()
            .exec();
        const rows = found.slice(0, 200);
        const last = rows[rows.length - 1];
        const next =
            found.length > 200 && last
                ? encodeCursor({ at: last.createdAt.toISOString(), id: last._id.toString() })
                : null;
        const projects = await ProjectModel.find({ _id: { $in: rows.map((r) => r.projectId) } })
            .session(sx)
            .lean()
            .exec();
        const staff = await StaffModel.find({
            _id: { $in: rows.flatMap((r) => r.notes.map((n) => n.byId)) },
        })
            .select({ name: 1, email: 1 })
            .session(sx)
            .lean()
            .exec();
        const staffName = new Map(staff.map((s) => [s._id.toString(), s.name ?? s.email]));
        const project = new Map(projects.map((p) => [p._id.toString(), p]));
        const names = await loadNames(
            projects.map((p) => p.clientId),
            projects.map((p) => p.agencyId),
            session,
        );
        return {
            next,
            requests: rows.map((r) => {
                const p = project.get(r.projectId.toString());
                return {
                    id: r._id.toString(),
                    projectId: r.projectId.toString(),
                    project: p?.title ?? "Project",
                    client: names.user(p?.clientId),
                    agency: names.agency(p?.agencyId),
                    scopeVersion: r.scopeVersion,
                    request: r.request,
                    raisedBy: r.raisedBy,
                    costMinor: r.costMinor,
                    weeks: r.weeks,
                    mvp: r.mvp,
                    status: r.status,
                    raisedAt: r.createdAt.toISOString(),
                    decidedAt: r.decidedAt?.toISOString() ?? null,
                    projectValueMinor: p?.budgetMinor ?? 0,
                    notes: r.notes.map((n) => ({
                        text: n.text,
                        by: staffName.get(n.byId.toString()) ?? "Staff",
                        at: n.at.toISOString(),
                    })),
                };
            }),
        };
    }

    public async addNote(
        staff: AuthenticatedStaff,
        id: string,
        text: string,
        session: ClientSession,
    ) {
        const _id = oid(id, "Change request");
        const res = await ChangeRequestModel.updateOne(
            { _id },
            { $push: { notes: { text, byId: new Types.ObjectId(staff.id), at: new Date() } } },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new NotFoundError("That change request does not exist.");
        await this.record(
            "delivery.change_note_added",
            staff,
            _id,
            { length: text.length },
            session,
        );
        return this.snapshot(session);
    }

    /** D-02: tells the waiting party, once per 24 hours, only while the request is awaiting. */
    public async nudge(staff: AuthenticatedStaff, id: string, session: ClientSession) {
        const _id = oid(id, "Change request");
        const request = await ChangeRequestModel.findById(_id).session(session).exec();
        if (!request) throw new NotFoundError("That change request does not exist.");
        if (request.status !== "awaiting")
            throw new ConflictError("Only an awaiting request can be nudged.");
        const now = Date.now();
        if (request.nudgedAt && now - request.nudgedAt.getTime() < nudge_cooldown_ms) {
            const hours = Math.ceil(
                (nudge_cooldown_ms - (now - request.nudgedAt.getTime())) / 3_600_000,
            );
            throw new ConflictError(`Already nudged. Try again in about ${hours} hour(s).`);
        }
        const project = await ProjectModel.findById(request.projectId).session(session).exec();
        const waiting = request.raisedBy === "client" ? project?.agencyId : project?.clientId;
        if (!waiting) throw new ConflictError("The other party is not known for this project.");
        const res = await ChangeRequestModel.updateOne(
            { _id, status: "awaiting", nudgedAt: request.nudgedAt },
            { $set: { nudgedAt: new Date(now) } },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That request changed. Reload and try again.");
        await queueNotice(
            {
                userId: waiting.toString(),
                kind: "delivery.change_nudged",
                title: "A change request is waiting for you",
                subtitle: "Please approve or reject it.",
                key: `change:${_id.toString()}:nudge:${now}`,
            },
            session,
        );
        await this.record("delivery.change_nudged", staff, _id, {}, session);
        return this.snapshot(session);
    }

    /** Customer side (not a route yet): a party raises a change on an active project. */
    public async raise(
        input: {
            projectId: string;
            by: Party;
            byId: string;
            request: string;
            costMinor: number;
            weeks: number;
            mvp?: string;
        },
        session?: ClientSession,
    ): Promise<string> {
        const project = await ProjectModel.findById(oid(input.projectId, "Project"))
            .session(session ?? null)
            .exec();
        if (!project?.agencyId) throw new NotFoundError("That project has no hired agency.");
        const owner = input.by === "client" ? project.clientId : project.agencyId;
        if (owner.toString() !== input.byId)
            throw new ForbiddenError("You are not a party to this project.");
        const [doc] = await ChangeRequestModel.create(
            [
                {
                    projectId: project._id,
                    raisedBy: input.by,
                    raisedById: new Types.ObjectId(input.byId),
                    scopeVersion: project.scopeVersion,
                    request: input.request,
                    costMinor: input.costMinor,
                    weeks: input.weeks,
                    mvp: input.mvp ?? "",
                },
            ],
            session ? { session } : undefined,
        );
        return doc!._id.toString();
    }

    /** Customer side: only the other party decides; both outcomes are final; approval opens the next scope version. */
    public async decide(
        userId: string,
        id: string,
        approve: boolean,
        session: ClientSession,
    ): Promise<void> {
        const request = await ChangeRequestModel.findById(oid(id, "Change request"))
            .session(session)
            .exec();
        if (!request) throw new NotFoundError("That change request does not exist.");
        const project = await ProjectModel.findById(request.projectId).session(session).exec();
        const other = request.raisedBy === "client" ? project?.agencyId : project?.clientId;
        if (other?.toString() !== userId || !project) {
            throw new ForbiddenError("Only the other party can decide this change.");
        }
        const res = await ChangeRequestModel.updateOne(
            { _id: request._id, status: "awaiting" },
            {
                $set: {
                    status: approve ? "approved" : "rejected",
                    decidedAt: new Date(),
                    decidedById: new Types.ObjectId(userId),
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("That request was already decided.");
        if (approve)
            await ProjectModel.updateOne(
                { _id: project._id },
                { $inc: { scopeVersion: 1 } },
                { session },
            ).exec();
    }

    private async record(
        event: "delivery.change_note_added" | "delivery.change_nudged",
        staff: AuthenticatedStaff,
        targetId: Types.ObjectId,
        metadata: Record<string, number>,
        session: ClientSession,
    ) {
        await this.audit.record(
            { event, actorId: staff.id, targetType: "change_request", targetId, metadata },
            { session },
        );
    }
}

export const changeRequestService = new ChangeRequestService();
