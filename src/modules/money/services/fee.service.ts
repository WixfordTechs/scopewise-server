import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, PreconditionFailedError } from "@shared/errors/app.error.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { revenue_streams, type RevenueStream } from "@modules/money/money.constants.js";
import { FeeVersionModel } from "@modules/money/models/fee-version.model.js";

const units: Record<RevenueStream, string> = {
    subscription: "per month",
    sponsorship: "per month",
    introduction: "per introduction",
    transaction: "of each released milestone",
};

/** Versioned fee schedule (F-09, M14-T04). Versions are never edited; a posting records the one it used. */
export class FeeService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async snapshot(session?: ClientSession) {
        const rows = await FeeVersionModel.find()
            .sort({ category: 1, version: -1 })
            .session(session ?? null)
            .lean()
            .exec();
        const staff = await StaffModel.find({
            _id: { $in: rows.map((r) => r.createdBy).filter(Boolean) },
        })
            .select({ name: 1, email: 1 })
            .session(session ?? null)
            .lean()
            .exec();
        const name = new Map(staff.map((s) => [s._id.toString(), s.name ?? s.email]));
        const fees = Object.fromEntries(
            revenue_streams.map((category) => [
                category,
                rows
                    .filter((r) => r.category === category)
                    .map((r) => ({
                        version: r.version,
                        kind: r.kind,
                        value: r.value,
                        unit: r.unit,
                        effectiveFrom: r.effectiveFrom.toISOString(),
                        tax: r.tax,
                        region: r.region,
                        keepExisting: r.keepExisting,
                        createdBy: r.createdBy
                            ? (name.get(r.createdBy.toString()) ?? "Staff")
                            : "System",
                    })),
            ]),
        );
        return { fees };
    }

    /** The version in force at `at`, or null when none is scheduled yet. */
    public async activeFor(category: RevenueStream, at: Date, session?: ClientSession) {
        return FeeVersionModel.findOne({ category, effectiveFrom: { $lte: at } })
            .sort({ effectiveFrom: -1, version: -1 })
            .session(session ?? null)
            .exec();
    }

    /** Refuses with 412 when no rate is set: no money moves on an invented rate (F-03). */
    public async requireTransactionFee(at: Date, session: ClientSession) {
        const version = await this.activeFor("transaction", at, session);
        if (!version) {
            throw new PreconditionFailedError(
                "No transaction fee is scheduled, so a release cannot be priced.",
            );
        }
        return version;
    }

    public async schedule(
        staff: AuthenticatedStaff | null,
        input: {
            category: RevenueStream;
            value: number;
            effectiveFrom: Date;
            tax: (typeof import("@modules/money/money.constants.js").fee_taxes)[number];
            region: (typeof import("@modules/money/money.constants.js").fee_regions)[number];
            keepExisting: boolean;
        },
        session: ClientSession,
    ) {
        if (input.effectiveFrom.getTime() < Date.now() - 60_000) {
            throw new ConflictError("A fee version must take effect now or later.");
        }
        const last = await FeeVersionModel.findOne({ category: input.category })
            .sort({ version: -1 })
            .session(session)
            .exec();
        const version = (last?.version ?? 0) + 1;
        const [doc] = await FeeVersionModel.create(
            [
                {
                    category: input.category,
                    version,
                    kind: input.category === "transaction" ? "percent" : "fixed",
                    value: input.value,
                    unit: units[input.category],
                    effectiveFrom: input.effectiveFrom,
                    tax: input.tax,
                    region: input.region,
                    keepExisting: input.keepExisting,
                    createdBy: staff ? new Types.ObjectId(staff.id) : null,
                },
            ],
            { session },
        );
        await this.audit.record(
            {
                event: "fees.version_scheduled",
                ...(staff ? { actorId: staff.id } : {}),
                targetType: "fee_version",
                targetId: doc!._id,
                metadata: {
                    category: input.category,
                    version,
                    value: input.value,
                    effectiveFrom: input.effectiveFrom.toISOString(),
                },
            },
            { session },
        );
        return this.snapshot(session);
    }
}

export const feeService = new FeeService();
