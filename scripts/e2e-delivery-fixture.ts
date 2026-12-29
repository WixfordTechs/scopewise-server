/**
 * Test-only fixture helper for the full-stack browser harness (throwaway database only).
 *
 * Actions:
 *   E2E_ACTION=hold-milestone  marks one milestone as having a held-payment marker (`fundId`) so the
 *                              non-money delivery state machine can be exercised without any payment or
 *                              ledger movement. It creates no Fund, invoice or ledger entry.
 *   E2E_ACTION=complete-project marks the project closed as completed (no closedReason, no money movement)
 *                              solely so the pre-money review-eligibility boundary can be tested; it creates
 *                              no Fund, invoice or ledger entry and never touches milestone payment states.
 *   E2E_ACTION=state           read-only snapshot of a project, its agreement versions, milestones,
 *                              changes, tasks, disputes, reviews, files, relevant audit events and money rows.
 *
 * Refuses production. Never called by application code or exposed over HTTP.
 */
const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const { Types } = await import("mongoose");
    const action = process.env.E2E_ACTION?.trim();
    const rawProjectId = process.env.E2E_PROJECT_ID?.trim() ?? "";
    if (env.isProduction) {
        console.error("Refusing to run e2e delivery fixture in production.");
        return 1;
    }
    if (!Types.ObjectId.isValid(rawProjectId)) {
        console.error("E2E_PROJECT_ID must be a valid project id.");
        return 1;
    }
    const projectId = new Types.ObjectId(rawProjectId);

    try {
        await connectDb();
        if (action === "hold-milestone") {
            const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
            const { MilestoneModel } = await import("@modules/delivery/models/milestone.model.js");
            const number = Number(process.env.E2E_MILESTONE_NUMBER ?? "1");
            const project = await ProjectModel.findById(projectId).lean().exec();
            if (!project) {
                console.error("Project not found.");
                return 1;
            }
            const milestone = await MilestoneModel.findOne({ projectId, number }).exec();
            if (!milestone) {
                console.error(`Milestone ${number} not found.`);
                return 1;
            }
            const fundId =
                milestone.fundId ??
                `E2E-HELD-${milestone._id.toString().slice(-8)}-${Date.now().toString(36)}`;
            await MilestoneModel.updateOne(
                { _id: milestone._id },
                { $set: { fundId, via: "e2e-fixture", fundedAt: new Date() } },
            ).exec();
            console.log(
                JSON.stringify({
                    action,
                    held: true,
                    projectId: rawProjectId,
                    milestoneId: milestone._id.toString(),
                    milestoneNumber: number,
                    fundId,
                }),
            );
            return 0;
        }
        if (action === "complete-project") {
            const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
            const result = await ProjectModel.updateOne(
                { _id: projectId },
                { $set: { status: "closed", closedReason: null } },
            ).exec();
            console.log(
                JSON.stringify({
                    action,
                    completed: result.matchedCount === 1,
                    projectId: rawProjectId,
                }),
            );
            return result.matchedCount === 1 ? 0 : 1;
        }
        if (action === "state") {
            const { ProjectModel } = await import("@modules/marketplace/models/project.model.js");
            const { AgreementModel } = await import("@modules/delivery/models/agreement.model.js");
            const { MilestoneModel } = await import("@modules/delivery/models/milestone.model.js");
            const { ChangeRequestModel } =
                await import("@modules/delivery/models/change-request.model.js");
            const { DisputeModel } = await import("@modules/delivery/models/dispute.model.js");
            const { TaskModel } = await import("@modules/delivery/models/task.model.js");
            const { ProjectActivityModel } =
                await import("@modules/delivery/models/project-activity.model.js");
            const { ReviewModel } = await import("@modules/delivery/models/review.model.js");
            const { AttachmentModel } = await import("@modules/media/models/attachment.model.js");
            const { AuditEventModel } = await import("@shared/audit/audit.model.js");
            const { FundModel } = await import("@modules/money/models/fund.model.js");
            const { LedgerEntryModel } =
                await import("@modules/money/models/ledger-entry.model.js");

            const project = await ProjectModel.findById(projectId).lean().exec();
            if (!project) {
                console.log(JSON.stringify({ found: false, projectId: rawProjectId }));
                return 0;
            }
            const [agreements, milestones, changes, tasks, disputes, activity, reviews] =
                await Promise.all([
                    AgreementModel.find({ projectId }).sort({ version: 1 }).lean().exec(),
                    MilestoneModel.find({ projectId }).sort({ number: 1 }).lean().exec(),
                    ChangeRequestModel.find({ projectId }).sort({ createdAt: 1 }).lean().exec(),
                    TaskModel.find({ projectId }).sort({ kind: -1, createdAt: 1 }).lean().exec(),
                    DisputeModel.find({ projectId }).sort({ openedAt: 1 }).lean().exec(),
                    ProjectActivityModel.find({ projectId }).sort({ at: 1 }).lean().exec(),
                    ReviewModel.find({ projectId }).lean().exec(),
                ]);
            const partyIds = [project.clientId, project.agencyId].filter(
                (value): value is NonNullable<typeof value> => Boolean(value),
            );
            const disputeIds = disputes.map((row) => row._id);
            const [projectAttachments, disputeAttachments, quarantinedAttachments] =
                await Promise.all([
                    AttachmentModel.find({ resourceType: "project", resourceId: projectId })
                        .sort({ createdAt: 1 })
                        .lean()
                        .exec(),
                    disputeIds.length > 0
                        ? AttachmentModel.find({
                              resourceType: "dispute",
                              resourceId: { $in: disputeIds },
                          })
                              .sort({ createdAt: 1 })
                              .lean()
                              .exec()
                        : Promise.resolve([]),
                    partyIds.length > 0
                        ? AttachmentModel.find({
                              scan: "quarantined",
                              ownerId: { $in: partyIds },
                          })
                              .sort({ createdAt: 1 })
                              .lean()
                              .exec()
                        : Promise.resolve([]),
                ]);
            const attachments = [
                ...new Map(
                    [...projectAttachments, ...disputeAttachments, ...quarantinedAttachments].map(
                        (row) => [row._id.toString(), row],
                    ),
                ).values(),
            ].sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime());
            const milestoneIds = milestones.map((row) => row._id);
            const funds = await FundModel.find({ milestoneId: { $in: milestoneIds } })
                .select({ _id: 1, status: 1, amountMinor: 1 })
                .lean()
                .exec();
            const ledgerEntries = await LedgerEntryModel.find({
                refId: { $in: [projectId, ...milestoneIds, ...funds.map((row) => row._id)] },
            })
                .select({ _id: 1, account: 1, direction: 1, amountMinor: 1 })
                .lean()
                .exec();
            const targetIds = [
                projectId,
                ...agreements.map((row) => row._id),
                ...milestoneIds,
                ...changes.map((row) => row._id),
                ...disputeIds,
                ...reviews.map((row) => row._id),
                ...attachments.map((row) => row._id),
            ];
            const auditEvents = await AuditEventModel.find({ targetId: { $in: targetIds } })
                .sort({ createdAt: 1 })
                .select({
                    event: 1,
                    actorId: 1,
                    targetType: 1,
                    targetId: 1,
                    metadata: 1,
                    createdAt: 1,
                })
                .lean()
                .exec();

            console.log(
                JSON.stringify({
                    found: true,
                    project: {
                        id: project._id.toString(),
                        title: project.title,
                        status: project.status,
                        closedReason: project.closedReason,
                        planStatus: project.planStatus,
                        scopeVersion: project.scopeVersion,
                        clientId: project.clientId.toString(),
                        agencyId: project.agencyId?.toString() ?? null,
                    },
                    agreements: agreements.map((row) => ({
                        id: row._id.toString(),
                        version: row.version,
                        scopeVersion: row.scopeVersion,
                        checksum: row.checksum,
                        readByClientAt: row.readByClientAt?.toISOString() ?? null,
                        readByAgencyAt: row.readByAgencyAt?.toISOString() ?? null,
                        acceptedByClient: row.acceptedByClient
                            ? {
                                  acceptedAt: row.acceptedByClient.acceptedAt.toISOString(),
                                  version: row.acceptedByClient.version,
                                  ip: row.acceptedByClient.ip,
                              }
                            : null,
                        acceptedByAgency: row.acceptedByAgency
                            ? {
                                  acceptedAt: row.acceptedByAgency.acceptedAt.toISOString(),
                                  version: row.acceptedByAgency.version,
                                  ip: row.acceptedByAgency.ip,
                              }
                            : null,
                        lockedAt: row.lockedAt?.toISOString() ?? null,
                        lockedBy: row.lockedBy,
                        createdAt: row.createdAt.toISOString(),
                    })),
                    milestones: milestones.map((row) => ({
                        id: row._id.toString(),
                        number: row.number,
                        scope: row.scope,
                        amountMinor: row.amountMinor,
                        state: row.state,
                        disputed: row.disputed,
                        result: row.result,
                        fundId: row.fundId,
                        via: row.via,
                        fundedAt: row.fundedAt?.toISOString() ?? null,
                        submittedAt: row.submittedAt?.toISOString() ?? null,
                        revisionCount: row.revisionCount,
                        deliverables: row.deliverables.map((item) => ({
                            number: item.number,
                            note: item.note,
                            links: item.links,
                            submittedAt: item.submittedAt.toISOString(),
                            reviewNote: item.reviewNote,
                        })),
                    })),
                    changes: changes.map((row) => ({
                        id: row._id.toString(),
                        request: row.request,
                        costMinor: row.costMinor,
                        weeks: row.weeks,
                        status: row.status,
                        raisedBy: row.raisedBy,
                        scopeVersion: row.scopeVersion,
                    })),
                    tasks: tasks.map((row) => ({
                        id: row._id.toString(),
                        title: row.title,
                        status: row.status,
                        assignee: row.assignee,
                        dueWeek: row.dueWeek,
                        kind: row.kind,
                    })),
                    disputes: disputes.map((row) => ({
                        id: row._id.toString(),
                        milestoneId: row.milestoneId.toString(),
                        status: row.status,
                        title: row.title,
                        openedBy: row.openedBy,
                        clientStatement: row.clientStatement,
                        agencyStatement: row.agencyStatement,
                        evidence: row.evidence.map((item) => ({
                            party: item.party,
                            name: item.name,
                        })),
                        ask: row.ask
                            ? {
                                  who: row.ask.who,
                                  text: row.ask.text,
                              }
                            : null,
                        outcome: row.outcome
                            ? {
                                  kind: row.outcome.kind,
                                  agencyPercent: row.outcome.agencyPercent,
                                  reason: row.outcome.reason,
                              }
                            : null,
                    })),
                    activity: activity.map((row) => ({
                        at: row.at.toISOString(),
                        actor: row.actor,
                        kind: row.kind,
                        text: row.text,
                    })),
                    reviews: reviews.map((row) => ({
                        id: row._id.toString(),
                        stars: row.stars,
                        text: row.text,
                        status: row.status,
                        clientId: row.clientId.toString(),
                        agencyId: row.agencyId.toString(),
                    })),
                    attachments: attachments.map((row) => ({
                        id: row._id.toString(),
                        filename: row.filename,
                        contentType: row.contentType,
                        bytes: row.bytes,
                        scan: row.scan,
                        publicId: row.publicId,
                        url: row.url,
                        deliveryType: row.deliveryType,
                        resourceType: row.resourceType,
                        resourceId: row.resourceId?.toString() ?? null,
                        ownerId: row.ownerId.toString(),
                        deletedAt: row.deletedAt?.toISOString() ?? null,
                    })),
                    money: {
                        funds: funds.map((row) => ({
                            id: row._id.toString(),
                            status: row.status,
                            amountMinor: row.amountMinor,
                        })),
                        ledgerEntries: ledgerEntries.length,
                    },
                    auditEvents: auditEvents.map((row) => ({
                        event: row.event,
                        actorId: row.actorId?.toString() ?? null,
                        targetType: row.targetType ?? null,
                        targetId: row.targetId?.toString() ?? null,
                        metadata: row.metadata ?? {},
                        at: row.createdAt.toISOString(),
                    })),
                }),
            );
            return 0;
        }
        console.error("E2E_ACTION must be hold-milestone or state.");
        return 1;
    } catch (error) {
        console.error(error);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
