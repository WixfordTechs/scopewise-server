import type { ClientSession, Types } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import type { CrmService } from "@modules/crm/services/crm.service.js";
import { ReviewModel, type ReviewScopeItem } from "@modules/review/models/review.model.js";
import { nextReviewReference } from "@modules/review/review-reference.js";
import type { ScopePackDoc } from "@modules/scope/models/scope-pack.model.js";

/** What the estimate knows when it hands a customer's brief to staff (R7-03, N-AI-01). */
export interface RoutedEstimate {
    readonly briefId: Types.ObjectId;
    readonly snapshotId: Types.ObjectId;
    readonly pack: Pick<ScopePackDoc, "items" | "openQuestions" | "answers">;
    readonly hours: ReadonlyMap<string, { o: number; m: number; p: number }>;
    readonly gate: "analyst" | "no_number";
    readonly confidence: number;
    readonly fullExpectedHours: number;
}

const item_cap_hours = 200;
const review_cap_hours = 2000;

/**
 * Sends an estimate that cannot show a number to a person. A medium or custom confidence ("analyst" gate) becomes
 * an open review in the Review Queue; a low one ("no number") becomes a client lead so a consultation can be
 * booked. The customer is told "an analyst is checking" by the estimate view, never a price (N-AI-01).
 * Routing the same snapshot twice finds the first review; nothing here calculates a price (RQ-06).
 */
export class ReviewIntakeService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly crm?: Pick<CrmService, "createLead">,
    ) {}

    public async route(input: RoutedEstimate, session: ClientSession): Promise<void> {
        const brief = await BriefModel.findById(input.briefId).session(session).lean().exec();
        if (!brief?.userId) return;
        const user = await UserModel.findById(brief.userId)
            .select({ name: 1, email: 1 })
            .session(session)
            .lean()
            .exec();
        const firstLine = (brief.text.split(/\r?\n/)[0] ?? "").slice(0, 120);
        const title = firstLine.length > 0 ? firstLine : "Customer brief";
        if (input.gate === "no_number") {
            // Loaded lazily: crm.service imports the estimate snapshot service, which imports this one.
            const crm =
                this.crm ?? (await import("@modules/crm/services/crm.service.js")).crmService;
            await crm.createLead(
                {
                    kind: "client",
                    name: user?.name ?? "Client",
                    email: user?.email,
                    project: title,
                    source: "Estimate (low confidence)",
                    createdBy: null,
                    briefRef: { userId: brief.userId, briefId: brief._id },
                },
                session,
            );
            return;
        }
        if (await ReviewModel.exists({ snapshotRef: input.snapshotId }).session(session)) return;

        let total = 0;
        const items: ReviewScopeItem[] = input.pack.items.map((item) => {
            const known = item.featureKey ? input.hours.get(item.featureKey) : undefined;
            const hours =
                known && item.status !== "excluded" && total < review_cap_hours
                    ? {
                          o: Math.min(known.o, item_cap_hours),
                          m: Math.min(known.m, item_cap_hours),
                          p: Math.min(known.p, item_cap_hours),
                      }
                    : undefined;
            if (hours) total += hours.p;
            return {
                itemId: item.itemId.slice(0, 64),
                featureKey: item.featureKey,
                name: item.name.slice(0, 200),
                status: item.status,
                ...(item.note ? { note: item.note.slice(0, 1000) } : {}),
                ...(hours ? { hours } : {}),
            };
        });
        const doc = await ReviewModel.create(
            [
                {
                    reference: nextReviewReference(),
                    status: "open",
                    version: 1,
                    type: input.pack.answers.type === "custom" ? "custom" : "medium",
                    confidence: Math.round(input.confidence),
                    language: brief.language,
                    brief: brief.text.slice(0, 20_000),
                    clientRef: brief.userId,
                    clientSnapshot: { ...(user?.name ? { name: user.name } : {}) },
                    projectSnapshot: { title },
                    items,
                    openQuestions: input.pack.openQuestions.map((q) => q.text),
                    answeredQuestions: [],
                    note: "",
                    // Hours as the engine computed them; no price until an analyst has reviewed it.
                    estimate: {
                        buildHours: Math.round(input.fullExpectedHours),
                        lowMinor: 0,
                        highMinor: 0,
                        currency: "BDT",
                    },
                    briefRef: input.briefId,
                    snapshotRef: input.snapshotId,
                },
            ],
            { session },
        );
        const row = doc[0];
        if (!row) throw new Error("The review could not be created.");
        await this.audit.record(
            {
                event: "review.requested",
                actorId: brief.userId.toString(),
                targetType: "review",
                targetId: row._id,
                targetSnapshot: { reference: row.reference, title },
                metadata: {
                    type: row.type,
                    confidence: row.confidence,
                    briefId: input.briefId.toString(),
                },
            },
            { session },
        );
    }
}

export const reviewIntakeService = new ReviewIntakeService();
