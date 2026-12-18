import { hasPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import type {
    StaffPermission,
    StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import { StaffModel, type StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { search_results_limit, type SearchEntry } from "@modules/search/search.schemas.js";
import { ReviewModel } from "@modules/review/models/review.model.js";
import { reviewPatternCondition } from "@modules/review/repositories/review.repository.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { vettingStatusLabel } from "@modules/verification/verification.constants.js";
import { CrmLeadModel } from "@modules/crm/models/crm-lead.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { ChangeRequestModel } from "@modules/delivery/models/change-request.model.js";
import { DisputeModel } from "@modules/delivery/models/dispute.model.js";

/**
 * Admin global search — section registry (M4-T05).
 *
 * One entry per searchable entity type. A later milestone adds a section by adding
 * an entry here; no route, controller or response shape changes. Two rules are
 * structural, not conventions:
 *
 * 1. `permissions` is **required**. A section may never be reachable by "everyone who
 *    is signed in" by omission — it must name `all_staff` explicitly or list the
 *    permissions that may see it (SA-16 is the only source of that matrix).
 * 2. A section with no collection yet is `available: false`, has no `search`, and is
 *    reported in `pendingKinds` so the UI can stay honest instead of silently empty.
 *
 * Visibility is decided by `visibleSections(role)` **before** any query runs, so a
 * caller without a section's permission gets no result and no count (no metadata
 * leak through search).
 */

/** Any signed-in staff member. Spelled out per section so it is never accidental. */
export const all_staff = "all_staff" as const;
export type SectionAudience = typeof all_staff | readonly StaffPermission[];

export type AvailableKind =
    "staff" | "user" | "review" | "app" | "lead" | "mproj" | "bid" | "cr" | "dispute";
export type SearchKind = AvailableKind;

export interface SearchSection {
    readonly kind: SearchKind;
    /** Where a result of this kind opens when it has no more specific route. */
    readonly href: string;
    readonly audience: SectionAudience;
    readonly available: boolean;
    readonly search?: (pattern: RegExp, limit: number) => Promise<readonly SearchEntry[]>;
}

const nameOf = (doc: StaffDoc | UserDoc): string => (doc.name?.trim() ? doc.name : doc.email);

export const search_sections: readonly SearchSection[] = [
    {
        kind: "staff",
        href: "/platform/staff",
        // Staff identity is visible to staff management and to platform settings.
        audience: ["staff", "settings"],
        available: true,
        search: async (pattern, limit) => {
            const docs = await StaffModel.find({
                status: "active",
                $or: [{ name: pattern }, { email: pattern }],
            })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "staff",
                id: doc._id.toString(),
                title: nameOf(doc),
                subtitle: `Staff member · ${doc.role}`,
                href: "/platform/staff",
            }));
        },
    },
    {
        kind: "user",
        href: "/platform/audit",
        // The only approved customer-data read surface (AUDIT-08).
        audience: ["audit"],
        available: true,
        search: async (pattern, limit) => {
            const docs = await UserModel.find({
                status: "active",
                $or: [{ name: pattern }, { email: pattern }],
            })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "user",
                id: doc._id.toString(),
                title: nameOf(doc),
                subtitle: "Customer account",
                href: "/platform/audit",
            }));
        },
    },
    {
        kind: "review",
        href: "/queue",
        // Same permission that opens the Review Queue (SA-16): search never widens access.
        audience: ["review"],
        available: true,
        search: async (pattern, limit) => {
            // `reviewPatternCondition` is the queue's own filter, so search and queue agree on what matches.
            const docs = await ReviewModel.find(reviewPatternCondition(pattern))
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "review",
                id: doc._id.toString(),
                title: `${doc.reference} · ${doc.projectSnapshot.title}`,
                subtitle: `Review request · ${doc.status}`,
                href: `/queue?drawer=review&id=${doc._id.toString()}`,
            }));
        },
    },
    {
        kind: "app",
        href: "/vetting",
        // Same permission that opens the vetting queue (SA-16).
        audience: ["vet"],
        available: true,
        search: async (pattern, limit) => {
            // The agency's name lives on its profile, so resolve names to agencies first (capped).
            const profiles = await AgencyProfileModel.find({ agencyName: pattern })
                .select({ userId: 1, agencyName: 1 })
                .limit(limit)
                .exec();
            if (profiles.length === 0) return [];

            const names = new Map(profiles.map((p) => [p.userId.toString(), p.agencyName]));
            const docs = await VerificationApplicationModel.find({
                agencyUserId: { $in: profiles.map((p) => p.userId) },
            })
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "app",
                id: doc._id.toString(),
                title: names.get(doc.agencyUserId.toString()) ?? "Agency",
                subtitle: `Agency application · ${vettingStatusLabel(doc.status)}`,
                href: `/vetting?drawer=app&id=${doc._id.toString()}`,
            }));
        },
    },
    {
        kind: "lead",
        href: "/crm",
        // Same permission that opens the CRM board (N-ADM-05): search never widens access.
        audience: ["crm"],
        available: true,
        search: async (pattern, limit) => {
            // Project and name only — the lead's email stays on the record, not in search results.
            const docs = await CrmLeadModel.find({
                open: true,
                $or: [{ name: pattern }, { company: pattern }, { project: pattern }],
            })
                .sort({ lastActivityAt: -1, _id: -1 })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "lead",
                id: doc._id.toString(),
                title: doc.project.trim() || doc.name,
                subtitle: `CRM lead · ${doc.kind} · ${doc.stage}`,
                href: `/crm?kind=${doc.kind}&view=list&drawer=lead&id=${doc._id.toString()}`,
            }));
        },
    },
    {
        kind: "mproj",
        href: "/moderation",
        audience: ["moderate"],
        available: true,
        search: async (pattern, limit) => {
            const docs = await ProjectModel.find({ title: pattern })
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "mproj",
                id: doc._id.toString(),
                title: doc.title,
                subtitle: `Marketplace project · ${doc.status}`,
                href: `/moderation?drawer=mproj&id=${doc._id.toString()}`,
            }));
        },
    },
    {
        kind: "bid",
        href: "/moderation?tab=bids",
        audience: ["moderate"],
        available: true,
        search: async (pattern, limit) => {
            // A bid has no title of its own; it is found by the project it is on.
            const projects = await ProjectModel.find({ title: pattern })
                .select({ title: 1 })
                .limit(limit)
                .exec();
            if (projects.length === 0) return [];
            const titles = new Map(projects.map((p) => [p._id.toString(), p.title]));
            const docs = await BidModel.find({ projectId: { $in: projects.map((p) => p._id) } })
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "bid",
                id: doc._id.toString(),
                title: `Bid on ${titles.get(doc.projectId.toString()) ?? "a project"}`,
                subtitle: `Marketplace bid · ${doc.status}`,
                href: "/moderation?tab=bids",
            }));
        },
    },
    {
        kind: "cr",
        href: "/change-requests",
        audience: ["moderate"],
        available: true,
        search: async (pattern, limit) => {
            // The request text is what staff wrote down for the scope change; no customer identity is read.
            const docs = await ChangeRequestModel.find({ request: pattern })
                .sort({ createdAt: -1, _id: -1 })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "cr",
                id: doc._id.toString(),
                title: doc.request.slice(0, 120),
                subtitle: `Change request · ${doc.status}`,
                href: "/change-requests?tab=all",
            }));
        },
    },
    {
        kind: "dispute",
        href: "/disputes",
        audience: ["moderate"],
        available: true,
        search: async (pattern, limit) => {
            const docs = await DisputeModel.find({ title: pattern })
                .sort({ openedAt: -1, _id: -1 })
                .limit(limit)
                .exec();

            return docs.map((doc) => ({
                kind: "dispute",
                id: doc._id.toString(),
                title: doc.title,
                subtitle: `Dispute · ${doc.status}`,
                href: `/disputes?drawer=dispute&id=${doc._id.toString()}`,
            }));
        },
    },
];

const maySee = (role: StaffRole, audience: SectionAudience): boolean =>
    audience === all_staff ? true : audience.some((permission) => hasPermission(role, permission));

/** Sections this role may query. Pure, so it is testable without a database. */
export const visibleSections = (role: StaffRole): readonly SearchSection[] =>
    search_sections.filter((section) => section.available && maySee(role, section.audience));

/** Kinds that are not searchable yet, in registry order. Empty now that every domain kind is live. */
export const pendingKinds = (): readonly string[] =>
    search_sections.filter((section) => !section.available).map((section) => section.kind);

/** Escape user input so the query can never become a regex. */
export const searchPattern = (query: string): RegExp =>
    new RegExp(query.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");

export const searchLimit = search_results_limit;
