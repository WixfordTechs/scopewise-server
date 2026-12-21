import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import {
    BadRequestError,
    ConflictError,
    NotFoundError,
    PreconditionFailedError,
    ValidationError,
} from "@shared/errors/app.error.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import {
    crm_limits,
    estimate_expiry_window_days,
    estimate_valid_days,
    forecast_probabilities,
    lead_sla_hours,
    type MessageChannel,
} from "@modules/crm/crm.constants.js";
import { checkStageMove, firstStage } from "@modules/crm/crm.stages.js";
import type { CreateLeadInput, OutcomeInput } from "@modules/crm/crm.schemas.js";
import { CrmLeadModel, type CrmLeadDoc } from "@modules/crm/models/crm-lead.model.js";
import { ConsultationModel } from "@modules/crm/models/consultation.model.js";
import { consentService } from "@modules/crm/services/consent.service.js";
import { estimateSnapshotService } from "@modules/estimate/services/estimate-snapshot.service.js";
import { EstimateSnapshotModel } from "@modules/estimate/models/estimate-snapshot.model.js";
import { ScopePackModel, packLabel } from "@modules/scope/models/scope-pack.model.js";
import { ReviewModel } from "@modules/review/models/review.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { FlagModel } from "@modules/marketplace/models/flag.model.js";
import { CampaignModel } from "@modules/marketplace/models/sponsorship-campaign.model.js";
import { MessageModel } from "@modules/messaging/models/message.model.js";
import { ChangeRequestModel } from "@modules/delivery/models/change-request.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { loadNames } from "@modules/delivery/services/names.js";

/** Bounded caps for CRM drawer related records; kept small so one drawer never loads a whole history. */
export const crm_related_caps = {
    projects: 20,
    bids: 50,
    messages: 20,
    changeRequests: 50,
    consultations: 20,
    campaigns: 10,
    flags: 20,
} as const;

const hour = 3_600_000;

const id = (value: string, what = "id"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new BadRequestError(`That is not a valid ${what}.`);
    return new Types.ObjectId(value);
};

const timelineEvent = (tone: "g" | "b" | "a", title: string, detail = "", at = new Date()) => ({
    _id: new Types.ObjectId(),
    tone,
    title,
    detail,
    at,
});

/** Keep the embedded arrays bounded: the newest entries win. */
const push = (field: "timeline" | "messages" | "tasks", value: unknown) => ({
    $each: [value],
    $slice: -crm_limits.embedded_max,
    ...(field === "timeline" ? {} : {}),
});

const summaryOf = (doc: CrmLeadDoc) => ({
    id: doc._id.toString(),
    kind: doc.kind,
    name: doc.name,
    company: doc.company,
    stage: doc.stage,
    source: doc.source,
    ownerId: doc.ownerId?.toString() ?? null,
    valueMinor: doc.valueMinor,
    currency: doc.currency,
    project: doc.project,
    outcome: doc.outcome,
    lostReason: doc.lostReason,
    lostNote: doc.lostNote,
    lastActivityAt: doc.lastActivityAt.toISOString(),
    slaAt: doc.slaMetAt ? null : (doc.slaAt?.toISOString() ?? null),
    dropoff: doc.dropoff,
    estimateAt: doc.estimateAt?.toISOString() ?? null,
    reminder: doc.reminder
        ? { channel: doc.reminder.channel, at: doc.reminder.at.toISOString() }
        : null,
    notes: doc.notes,
    tasks: doc.tasks.map((task) => ({
        id: task._id.toString(),
        text: task.text,
        dueAt: task.dueAt.toISOString(),
        done: task.done,
        createdById: task.createdBy.toString(),
    })),
    timeline: [...doc.timeline]
        .sort((a, b) => b.at.getTime() - a.at.getTime())
        .map((entry) => ({
            id: entry._id.toString(),
            tone: entry.tone,
            title: entry.title,
            detail: entry.detail,
            at: entry.at.toISOString(),
        })),
    messageCount: doc.messages.length,
    hasEstimateLink: doc.briefRef !== null,
});

const detailOf = (doc: CrmLeadDoc) => ({
    ...summaryOf(doc),
    messages: doc.messages.map((message) => ({
        id: message._id.toString(),
        channel: message.channel,
        direction: message.direction,
        text: message.text,
        at: message.at.toISOString(),
    })),
});

export class CrmService {
    constructor(private readonly audit: AuditService = auditService) {}

    /**
     * The board and list: no message bodies (N-ADM-04, C-09).
     *
     * The board has no pagination (N-ADM-04 approved full prototype parity), so the projection keeps each row
     * small: message bodies are never loaded, only their ids (the summary carries `messages.length`), and lean
     * documents avoid hydrating Mongoose instances for every lead and staff row.
     */
    public async snapshot(viewerId: string) {
        const [leads, staff] = await Promise.all([
            CrmLeadModel.find()
                .sort({ lastActivityAt: -1 })
                .select({
                    "messages.text": 0,
                    "messages.channel": 0,
                    "messages.direction": 0,
                    "messages.at": 0,
                })
                .lean<CrmLeadDoc[]>()
                .exec(),
            StaffModel.find({ status: "active" })
                .sort({ name: 1 })
                .select({ name: 1, email: 1, role: 1 })
                .lean()
                .exec(),
        ]);
        return {
            leads: leads.map(summaryOf),
            staff: staff.map((member) => ({
                id: member._id.toString(),
                name: member.name ?? member.email,
                analyst: member.role === "analyst",
            })),
            rules: {
                leadSlaHours: lead_sla_hours,
                estimateValidDays: estimate_valid_days,
                expiryWindowDays: estimate_expiry_window_days,
                forecastProbabilities: { ...forecast_probabilities },
            },
            viewerId,
        };
    }

    public async lead(leadId: string, session?: ClientSession) {
        const doc = await this.load(leadId, session);
        return { ...detailOf(doc), related: await this.related(doc, session) };
    }

    /**
     * Related records for the drawer, resolved from existing modules in bounded, batched queries (no N+1,
     * no unbounded find, no message file hydration). `unavailable` distinguishes a missing account/brief
     * link from a genuinely empty collection; `truncated` says a cap was reached.
     */
    private async related(lead: CrmLeadDoc, session?: ClientSession) {
        const sx = session ?? null;
        const caps = crm_related_caps;
        const unavailable: string[] = [];
        let linkedUserId: Types.ObjectId | null = lead.briefRef?.userId ?? null;
        if (!linkedUserId && lead.email) {
            const linkedUser = await UserModel.findOne({
                email: lead.email,
                status: { $ne: "deleted" },
            })
                .select({ _id: 1 })
                .session(sx)
                .lean()
                .exec();
            linkedUserId = linkedUser?._id ?? null;
        }
        const linked = Boolean(lead.briefRef ?? linkedUserId);

        const projectFilter = (() => {
            if (lead.kind === "agency") {
                return linkedUserId ? { agencyId: linkedUserId } : null;
            }
            const ors: Record<string, unknown>[] = [];
            if (linkedUserId) ors.push({ clientId: linkedUserId });
            if (lead.briefRef?.briefId) ors.push({ briefId: lead.briefRef.briefId });
            if (ors.length === 0) return null;
            return ors.length === 1 ? ors[0] : { $or: ors };
        })();

        if (!linked) {
            unavailable.push(
                lead.kind === "agency"
                    ? "No customer account matches this agency email, so related account records cannot be matched."
                    : "No customer account or brief is linked to this lead, so related records cannot be matched.",
            );
        } else if (lead.kind === "client" && !lead.briefRef) {
            unavailable.push(
                "This lead is not linked to a brief, so no Scope Pack or estimate can be matched.",
            );
        }

        const briefId = lead.briefRef?.briefId ?? null;
        const [
            projectRowsRaw,
            scopePack,
            estimate,
            review,
            consultationsRaw,
            profile,
            application,
            campaignsRaw,
            flagsRaw,
        ] = await Promise.all([
            projectFilter
                ? ProjectModel.find(projectFilter)
                      .sort({ postedAt: -1, _id: -1 })
                      .limit(caps.projects + 1)
                      .select({
                          title: 1,
                          status: 1,
                          closedReason: 1,
                          postedAt: 1,
                          clientId: 1,
                          agencyId: 1,
                          briefId: 1,
                      })
                      .session(sx)
                      .lean()
                      .exec()
                : [],
            briefId
                ? ScopePackModel.findOne({ briefId, status: "locked" })
                      .select({ number: 1, items: 1, lockedAt: 1 })
                      .session(sx)
                      .lean()
                      .exec()
                : null,
            briefId
                ? EstimateSnapshotModel.findOne({ briefId, status: "current" })
                      .select({ confidence: 1, price: 1 })
                      .session(sx)
                      .lean()
                      .exec()
                : null,
            briefId
                ? ReviewModel.findOne({ briefRef: briefId })
                      .sort({ createdAt: -1, _id: -1 })
                      .select({ reference: 1 })
                      .session(sx)
                      .lean()
                      .exec()
                : null,
            ConsultationModel.find({ leadId: lead._id })
                .sort({ startsAt: -1, _id: -1 })
                .limit(caps.consultations + 1)
                .select({
                    startsAt: 1,
                    status: 1,
                    channel: 1,
                    ownerId: 1,
                    questions: 1,
                    answered: 1,
                    outcomeNote: 1,
                })
                .session(sx)
                .lean()
                .exec(),
            lead.kind === "agency" && linkedUserId
                ? AgencyProfileModel.findOne({ userId: linkedUserId })
                      .select({ agencyName: 1, tier: 1, verification: 1 })
                      .session(sx)
                      .lean()
                      .exec()
                : null,
            lead.kind === "agency" && linkedUserId
                ? VerificationApplicationModel.findOne({ agencyUserId: linkedUserId })
                      .sort({ createdAt: -1, _id: -1 })
                      .select({
                          status: 1,
                          tier: 1,
                          checks: 1,
                          affiliated: 1,
                          completedProjects: 1,
                      })
                      .session(sx)
                      .lean()
                      .exec()
                : null,
            lead.kind === "agency" && linkedUserId
                ? CampaignModel.find({ agencyId: linkedUserId })
                      .sort({ createdAt: -1, _id: -1 })
                      .limit(caps.campaigns + 1)
                      .select({ categories: 1, status: 1 })
                      .session(sx)
                      .lean()
                      .exec()
                : [],
            lead.kind === "agency" && linkedUserId
                ? FlagModel.find({ agencyId: linkedUserId })
                      .sort({ createdAt: -1, _id: -1 })
                      .limit(caps.flags + 1)
                      .select({ kind: 1, location: 1, status: 1, action: 1, createdAt: 1 })
                      .session(sx)
                      .lean()
                      .exec()
                : [],
        ]);

        let truncated = false;
        const projects = projectRowsRaw.slice(0, caps.projects);
        if (projectRowsRaw.length > caps.projects) truncated = true;
        const consultationRows = consultationsRaw.slice(0, caps.consultations);
        if (consultationsRaw.length > caps.consultations) truncated = true;
        const campaigns = campaignsRaw.slice(0, caps.campaigns);
        if (campaignsRaw.length > caps.campaigns) truncated = true;
        const flags = flagsRaw.slice(0, caps.flags);
        if (flagsRaw.length > caps.flags) truncated = true;

        const projectIds = projects.map((p) => p._id);
        const [bidRowsRaw, changeRowsRaw, messageRowsRaw] = projectIds.length
            ? await Promise.all([
                  BidModel.find({ projectId: { $in: projectIds } })
                      .sort({ createdAt: -1, _id: -1 })
                      .limit(caps.bids + 1)
                      .select({
                          projectId: 1,
                          agencyId: 1,
                          amountMinor: 1,
                          weeks: 1,
                          fit: 1,
                          leftOut: 1,
                          status: 1,
                          version: 1,
                          createdAt: 1,
                      })
                      .session(sx)
                      .lean()
                      .exec(),
                  ChangeRequestModel.find({ projectId: { $in: projectIds } })
                      .sort({ createdAt: -1, _id: -1 })
                      .limit(caps.changeRequests + 1)
                      .select({
                          projectId: 1,
                          request: 1,
                          raisedBy: 1,
                          costMinor: 1,
                          weeks: 1,
                          status: 1,
                      })
                      .session(sx)
                      .lean()
                      .exec(),
                  MessageModel.find({ projectId: { $in: projectIds } })
                      .sort({ createdAt: -1, _id: -1 })
                      .limit(caps.messages + 1)
                      .select({ projectId: 1, agencyId: 1, senderId: 1, text: 1, createdAt: 1 })
                      .session(sx)
                      .lean()
                      .exec(),
              ])
            : [[], [], []];

        const bidsRaw = bidRowsRaw.slice(0, caps.bids);
        if (bidRowsRaw.length > caps.bids) truncated = true;
        const changesRaw = changeRowsRaw.slice(0, caps.changeRequests);
        if (changeRowsRaw.length > caps.changeRequests) truncated = true;
        const messagesRaw = messageRowsRaw.slice(0, caps.messages);
        if (messageRowsRaw.length > caps.messages) truncated = true;

        const projectById = new Map(projects.map((p) => [p._id.toString(), p]));
        const clientIds = projects.map((p) => p.clientId);
        const agencyIds = [
            ...projects.map((p) => p.agencyId),
            ...bidsRaw.map((b) => b.agencyId),
            ...messagesRaw.map((m) => m.agencyId),
        ];
        const names = await loadNames(clientIds, agencyIds, session);

        const projectView = projects.map((p) => ({
            id: p._id.toString(),
            title: p.title,
            status: p.status,
            closedReason: p.closedReason ?? null,
            postedAt: p.postedAt.toISOString(),
        }));
        const firstProject = projects[0] ?? null;

        const scopeView = scopePack
            ? {
                  version: packLabel(scopePack.number),
                  confidence: estimate?.confidence.score ?? 0,
                  estimateLowMinor: estimate?.price?.low.totalMinor ?? null,
                  estimateHighMinor: estimate?.price?.high.totalMinor ?? null,
                  items: scopePack.items.map((item) => ({
                      key: item.itemId,
                      name: item.name,
                      status: item.status,
                  })),
                  reviewId: review?.reference ?? null,
              }
            : null;

        const bidView = bidsRaw.map((b) => {
            const project = projectById.get(b.projectId.toString());
            return {
                id: b._id.toString(),
                projectId: b.projectId.toString(),
                project: project?.title ?? "Project",
                agency: names.agency(b.agencyId),
                amountMinor: b.amountMinor,
                weeks: b.weeks,
                fit: b.fit ?? null,
                leftOut: [...b.leftOut],
                state: b.status,
            };
        });

        const visibleBids = bidView.filter(
            (b) => b.state === "submitted" || b.state === "shortlisted" || b.state === "won",
        );
        const proposal = (() => {
            if (firstProject && lead.kind === "client") {
                const won = bidView.find((b) => b.state === "won");
                if (won) {
                    const raw = bidsRaw.find((b) => b._id.toString() === won.id);
                    return {
                        status: "Accepted" as const,
                        from: won.agency,
                        amountMinor: won.amountMinor,
                        version: raw?.version ?? 1,
                        updatedAt: (raw?.createdAt ?? firstProject.postedAt).toISOString(),
                    };
                }
                if (visibleBids.length > 0) {
                    const latest = visibleBids[0]!;
                    const raw = bidsRaw.find((b) => b._id.toString() === latest.id);
                    const agencies = new Set(visibleBids.map((b) => b.agency));
                    return {
                        status: "Bids in" as const,
                        from:
                            agencies.size === 1
                                ? latest.agency
                                : `${agencies.size} verified agencies`,
                        amountMinor: latest.amountMinor,
                        version: raw?.version ?? 1,
                        updatedAt: (raw?.createdAt ?? firstProject.postedAt).toISOString(),
                    };
                }
            }
            return null;
        })();

        const conversation = messagesRaw.map((m) => {
            const project = projectById.get(m.projectId.toString());
            const senderIsClient = project ? m.senderId.equals(project.clientId) : false;
            const clientName = project ? names.user(project.clientId) : "Client";
            const agencyDisplay = names.agency(m.agencyId);
            const who = senderIsClient ? clientName : agencyDisplay;
            const to = senderIsClient ? agencyDisplay : clientName;
            return {
                id: m._id.toString(),
                projectId: m.projectId.toString(),
                project: project?.title ?? "Project",
                agencyId: m.agencyId.toString(),
                agency: agencyDisplay,
                side: senderIsClient ? ("client" as const) : ("agency" as const),
                who,
                to,
                text: m.text,
                at: m.createdAt.toISOString(),
            };
        });

        const changeRequests = changesRaw.map((c) => ({
            id: c._id.toString(),
            projectId: c.projectId.toString(),
            request: c.request,
            from: c.raisedBy,
            costMinor: c.costMinor,
            weeks: c.weeks,
            status: c.status,
        }));

        const consultations = consultationRows.map((c) => ({
            id: c._id.toString(),
            startsAt: c.startsAt.toISOString(),
            status: c.status,
            channel: c.channel,
            ownerId: c.ownerId.toString(),
            openQuestions: Math.max(0, c.questions.length - c.answered.length),
            outcome: c.outcomeNote,
        }));

        const account =
            lead.kind === "agency" && linkedUserId
                ? {
                      applicationId: application?._id.toString() ?? null,
                      verification:
                          application?.status ??
                          (profile?.verification.status &&
                          profile.verification.status !== "not_started"
                              ? profile.verification.status
                              : null),
                      checksPassed: application
                          ? Object.values(application.checks).filter((state) => state === 1).length
                          : profile
                            ? Object.values(profile.verification.checks).filter(
                                  (state) => state === 1,
                              ).length
                            : 0,
                      totalChecks: 7,
                      tier: application?.tier ?? profile?.tier ?? null,
                      affiliated: application?.affiliated ?? false,
                      subscription: null,
                      sponsorships: campaigns.map((c) => ({
                          id: c._id.toString(),
                          categories: [...c.categories],
                          status: c.status === "rejected" ? ("stopped" as const) : c.status,
                      })),
                      flags: flags.map((f) => ({
                          kind: f.kind,
                          where: f.location,
                          status: f.status,
                          ...(f.status === "resolved" && f.action ? { resolution: f.action } : {}),
                          at: f.createdAt.toISOString(),
                      })),
                  }
                : null;

        return {
            linked,
            unavailable,
            scope: scopeView,
            projects: projectView,
            proposal,
            projectRef: firstProject?._id.toString() ?? null,
            projectTitle: firstProject?.title ?? null,
            bids: bidView,
            conversation,
            changeRequests,
            consultations,
            account,
            truncated,
        };
    }

    /**
     * Staff "Add lead". With an email the lead is idempotent: one **open** lead per (kind, email), enforced by a
     * partial unique index, and a repeat returns the existing lead with a timeline note instead of a second one.
     */
    public async createByStaff(actorId: string, input: CreateLeadInput, session: ClientSession) {
        const result = await this.createLead(
            { ...input, source: "Staff", createdBy: id(actorId) },
            session,
        );
        await this.audit.record(
            {
                event: result.created ? "crm.lead_created" : "crm.lead_matched",
                actorId,
                targetType: "crm_lead",
                targetId: result.lead._id.toString(),
                metadata: { kind: result.lead.kind, source: "Staff" },
            },
            { session },
        );
        return { leadId: result.lead._id.toString(), created: result.created };
    }

    /**
     * The shared creation path, also used by Quick Estimate capture (M9-T16). Returns the existing open lead when
     * the same (kind, email) already has one.
     */
    public async createLead(
        input: CreateLeadInput & {
            source: string;
            createdBy: Types.ObjectId | null;
            consentVersion?: string | null;
            briefRef?: { userId: Types.ObjectId; briefId: Types.ObjectId } | null;
            valueMinor?: number;
        },
        session: ClientSession,
    ): Promise<{ lead: CrmLeadDoc; created: boolean }> {
        const email = input.email?.toLowerCase() ?? null;
        if (email) {
            const existing = await CrmLeadModel.findOne({ kind: input.kind, email, open: true })
                .session(session)
                .exec();
            if (existing) {
                await CrmLeadModel.updateOne(
                    { _id: existing._id },
                    {
                        $push: {
                            timeline: push(
                                "timeline",
                                timelineEvent("b", "Contacted again", `Via ${input.source}`),
                            ),
                        },
                        $set: { lastActivityAt: new Date() },
                    },
                    { session },
                );
                return { lead: existing, created: false };
            }
        }
        const now = new Date();
        try {
            const [lead] = await CrmLeadModel.create(
                [
                    {
                        kind: input.kind,
                        name:
                            input.name ??
                            (input.kind === "client" ? "New client lead" : "New agency lead"),
                        company: input.company ?? "",
                        email,
                        source: input.source,
                        stage: firstStage(input.kind),
                        project: input.project ?? "",
                        valueMinor: input.valueMinor ?? 0,
                        slaAt: new Date(now.getTime() + lead_sla_hours * hour),
                        estimateAt: input.briefRef ? now : null,
                        briefRef: input.briefRef ?? null,
                        consentVersion: input.consentVersion ?? null,
                        lastActivityAt: now,
                        createdBy: input.createdBy,
                        createdAt: now,
                        timeline: [
                            timelineEvent("g", "Lead created", `Source: ${input.source}`, now),
                        ],
                    },
                ],
                { session },
            );
            if (!lead) throw new Error("Lead was not created");
            return { lead, created: true };
        } catch (error) {
            if ((error as { code?: number }).code === 11000) {
                throw new ConflictError("An open lead with that email already exists.");
            }
            throw error;
        }
    }

    /**
     * Quick Estimate capture (M9-T16). Refused until legal has set the consent wording, and refused when the caller
     * agreed to a different version than the one now live: collecting contact data without the agreed text is the
     * legal risk the plan names. Idempotent on (client, email) through `createLead`.
     */
    public async captureQuickEstimate(
        input: {
            name: string;
            email: string;
            company?: string;
            project?: string;
            consentVersion: number;
            briefRef?: { userId: Types.ObjectId; briefId: Types.ObjectId };
            valueMinor?: number;
        },
        session: ClientSession,
    ) {
        const consent = await consentService.get(session);
        if (!consent.configured) {
            throw new PreconditionFailedError(
                "Lead capture is off until the consent wording is set in Settings.",
            );
        }
        if (input.consentVersion !== consent.version) {
            throw new PreconditionFailedError(
                "The consent wording changed. Show the current text and ask again.",
            );
        }
        const result = await this.createLead(
            {
                kind: "client",
                name: input.name,
                email: input.email,
                ...(input.company !== undefined && { company: input.company }),
                ...(input.project !== undefined && { project: input.project }),
                source: "Quick Estimate",
                createdBy: null,
                consentVersion: `v${consent.version}`,
                briefRef: input.briefRef ?? null,
                ...(input.valueMinor !== undefined && { valueMinor: input.valueMinor }),
            },
            session,
        );
        await this.audit.record(
            {
                event: result.created ? "crm.lead_created" : "crm.lead_matched",
                targetType: "crm_lead",
                targetId: result.lead._id.toString(),
                metadata: { kind: "client", source: "Quick Estimate" },
            },
            { session },
        );
        return { leadId: result.lead._id.toString(), created: result.created };
    }

    public async setStage(actorId: string, leadId: string, stage: string, session: ClientSession) {
        const lead = await this.load(leadId, session);
        const move = checkStageMove(lead.kind, lead.stage, stage);
        if (!move.ok) {
            throw new ValidationError([{ field: "stage", message: move.reason }], move.reason);
        }
        await this.touch(
            lead._id,
            { $set: { stage } },
            timelineEvent("b", `Stage: ${lead.stage} → ${stage}`),
            session,
        );
        await this.record(
            "crm.stage_changed",
            actorId,
            lead._id,
            { from: lead.stage, to: stage },
            session,
        );
        return this.lead(leadId, session);
    }

    public async setOwner(
        actorId: string,
        leadId: string,
        ownerId: string | null,
        session: ClientSession,
    ) {
        const lead = await this.load(leadId, session);
        let ownerName = "nobody";
        if (ownerId) {
            const owner = await StaffModel.findOne({ _id: id(ownerId), status: "active" })
                .session(session)
                .exec();
            if (!owner) throw new NotFoundError("That staff member is not active.");
            ownerName = owner.name ?? owner.email;
        }
        const first = lead.slaMetAt === null && ownerId !== null;
        await this.touch(
            lead._id,
            {
                $set: {
                    ownerId: ownerId ? id(ownerId) : null,
                    ...(first && { slaMetAt: new Date() }),
                },
            },
            timelineEvent("b", `Owner: ${ownerName}`),
            session,
        );
        await this.record(
            "crm.owner_changed",
            actorId,
            lead._id,
            { assigned: ownerId !== null },
            session,
        );
        return this.lead(leadId, session);
    }

    public async logMessage(
        actorId: string,
        leadId: string,
        input: { channel: MessageChannel; text: string },
        session: ClientSession,
        kind: "message" | "reminder" = "message",
    ) {
        const lead = await this.load(leadId, session);
        const now = new Date();
        await CrmLeadModel.updateOne(
            { _id: lead._id },
            {
                $push: {
                    messages: push("messages", {
                        _id: new Types.ObjectId(),
                        channel: input.channel,
                        direction: "out",
                        text: input.text,
                        at: now,
                    }),
                    timeline: push(
                        "timeline",
                        timelineEvent(
                            "a",
                            kind === "reminder"
                                ? `Reminder logged (${input.channel})`
                                : `${input.channel} logged`,
                            "",
                            now,
                        ),
                    ),
                },
                $set: {
                    lastActivityAt: now,
                    ...(kind === "reminder" && { reminder: { channel: input.channel, at: now } }),
                    ...(lead.slaMetAt === null && { slaMetAt: now }),
                },
            },
            { session },
        );
        await this.record(
            kind === "reminder" ? "crm.reminder_logged" : "crm.message_logged",
            actorId,
            lead._id,
            { channel: input.channel },
            session,
        );
        return this.lead(leadId, session);
    }

    public async addTask(
        actorId: string,
        leadId: string,
        input: { text: string; dueHours: 4 | 24 | 72 },
        session: ClientSession,
    ) {
        const lead = await this.load(leadId, session);
        const now = new Date();
        await CrmLeadModel.updateOne(
            { _id: lead._id },
            {
                $push: {
                    tasks: push("tasks", {
                        _id: new Types.ObjectId(),
                        text: input.text,
                        dueAt: new Date(now.getTime() + input.dueHours * hour),
                        done: false,
                        createdBy: id(actorId),
                    }),
                    timeline: push("timeline", timelineEvent("a", "Task added", input.text, now)),
                },
                $set: { lastActivityAt: now },
            },
            { session },
        );
        await this.record(
            "crm.task_added",
            actorId,
            lead._id,
            { dueHours: input.dueHours },
            session,
        );
        return this.lead(leadId, session);
    }

    public async setTaskDone(
        actorId: string,
        leadId: string,
        taskId: string,
        done: boolean,
        session: ClientSession,
    ) {
        const result = await CrmLeadModel.updateOne(
            { _id: id(leadId), "tasks._id": id(taskId) },
            { $set: { "tasks.$.done": done, lastActivityAt: new Date() } },
            { session },
        );
        if (result.matchedCount === 0) throw new NotFoundError("That task is not on this lead.");
        await this.record("crm.task_done_changed", actorId, id(leadId), { done }, session);
        return this.lead(leadId, session);
    }

    public async saveNote(actorId: string, leadId: string, note: string, session: ClientSession) {
        const lead = await this.load(leadId, session);
        await CrmLeadModel.updateOne(
            { _id: lead._id },
            { $set: { notes: note, lastActivityAt: new Date() } },
            { session },
        );
        await this.record("crm.note_saved", actorId, lead._id, { length: note.length }, session);
        return this.lead(leadId, session);
    }

    /** Won, lost (reason required) or reopen. The stage is untouched, so a reopen needs nothing restored (C-02). */
    public async setOutcome(
        actorId: string,
        leadId: string,
        input: OutcomeInput,
        session: ClientSession,
    ) {
        const lead = await this.load(leadId, session);
        if (input.outcome === "reopen") {
            if (lead.outcome === "open") throw new ConflictError("This lead is already open.");
            await this.touch(
                lead._id,
                { $set: { outcome: "open", open: true, lostReason: null, lostNote: null } },
                timelineEvent("b", "Reopened"),
                session,
            );
        } else {
            if (lead.outcome !== "open") {
                throw new ConflictError(
                    `This lead is already marked ${lead.outcome}. Reopen it first.`,
                );
            }
            await this.touch(
                lead._id,
                {
                    $set: {
                        outcome: input.outcome,
                        open: false,
                        lostReason: input.outcome === "lost" ? (input.lostReason ?? null) : null,
                        lostNote: input.outcome === "lost" ? (input.lostNote ?? null) : null,
                    },
                },
                timelineEvent(
                    input.outcome === "won" ? "g" : "a",
                    input.outcome === "won" ? "Marked won" : `Marked lost: ${input.lostReason}`,
                ),
                session,
            );
        }
        await this.record(
            "crm.outcome_set",
            actorId,
            lead._id,
            { outcome: input.outcome, reason: input.lostReason ?? null },
            session,
        );
        return this.lead(leadId, session);
    }

    /**
     * Re-run the approved estimate over the lead's linked brief (C-05). Never edits a price: it asks the engine for
     * a new snapshot, so the number is always one the engine produced from a locked Scope Pack.
     */
    public async refreshEstimate(actorId: string, leadId: string, session: ClientSession) {
        const lead = await this.load(leadId, session);
        if (!lead.briefRef) {
            throw new PreconditionFailedError("This lead has no linked estimate to refresh.");
        }
        const view = await estimateSnapshotService.create(
            lead.briefRef.userId.toString(),
            lead.briefRef.briefId.toString(),
            { session },
        );
        const now = new Date();
        await this.touch(
            lead._id,
            { $set: { estimateAt: now } },
            timelineEvent("g", "Estimate refreshed", `Snapshot ${view.number ?? ""}`.trim(), now),
            session,
        );
        await this.record("crm.estimate_refreshed", actorId, lead._id, {}, session);
        return this.lead(leadId, session);
    }

    private async touch(
        leadId: Types.ObjectId,
        update: Record<string, unknown>,
        event: ReturnType<typeof timelineEvent>,
        session: ClientSession,
    ): Promise<void> {
        const set = (update.$set ?? {}) as Record<string, unknown>;
        await CrmLeadModel.updateOne(
            { _id: leadId },
            {
                ...update,
                $set: { ...set, lastActivityAt: event.at },
                $push: { timeline: push("timeline", event) },
            },
            { session },
        );
    }

    private async load(leadId: string, session?: ClientSession): Promise<CrmLeadDoc> {
        const doc = await CrmLeadModel.findById(id(leadId, "lead id"))
            .session(session ?? null)
            .exec();
        if (!doc) throw new NotFoundError("That lead does not exist.");
        return doc;
    }

    private async record(
        event:
            | "crm.lead_created"
            | "crm.lead_matched"
            | "crm.stage_changed"
            | "crm.owner_changed"
            | "crm.message_logged"
            | "crm.reminder_logged"
            | "crm.task_added"
            | "crm.task_done_changed"
            | "crm.note_saved"
            | "crm.outcome_set"
            | "crm.estimate_refreshed",
        actorId: string,
        leadId: Types.ObjectId,
        metadata: Record<string, string | number | boolean | null>,
        session: ClientSession,
    ): Promise<void> {
        await this.audit.record(
            { event, actorId, targetType: "crm_lead", targetId: leadId.toString(), metadata },
            { session },
        );
    }
}

export const crmService = new CrmService();
