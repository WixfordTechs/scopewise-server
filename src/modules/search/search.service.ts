import { hasPermission } from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import { StaffModel, type StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import {
    search_results_limit,
    type SearchEntry,
    type SearchResponse,
} from "@modules/search/search.schemas.js";

/** Escape user input so the query can never become a regex. */
const escapeRegExp = (value: string): string => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const nameOf = (doc: StaffDoc | UserDoc): string => (doc.name?.trim() ? doc.name : doc.email);

/**
 * M4-T05 skeleton search.
 *
 * Sections are permission-gated before querying: staff identity needs
 * `staff` or `settings`, customer identity needs `audit`. Suspended and
 * invited staff, and pending/suspended/deleted customers, are never
 * returned. Domain entity types (leads, reviews, applications, projects,
 * change requests) have no collection yet and are reported as pending.
 */
export class SearchService {
    public async search(staff: AuthenticatedStaff, query: string): Promise<SearchResponse> {
        const entries: SearchEntry[] = [];
        const pattern = new RegExp(escapeRegExp(query), "i");

        if (hasPermission(staff.role, "staff") || hasPermission(staff.role, "settings")) {
            const staffDocs = await StaffModel.find({
                status: "active",
                $or: [{ name: pattern }, { email: pattern }],
            })
                .limit(search_results_limit)
                .exec();
            for (const doc of staffDocs) {
                entries.push({
                    kind: "staff",
                    id: doc._id.toString(),
                    title: nameOf(doc),
                    subtitle: `Staff member · ${doc.role}`,
                    href: "/platform/staff",
                });
            }
        }

        if (hasPermission(staff.role, "audit")) {
            const userDocs = await UserModel.find({
                status: "active",
                $or: [{ name: pattern }, { email: pattern }],
            })
                .limit(search_results_limit)
                .exec();
            for (const doc of userDocs) {
                entries.push({
                    kind: "user",
                    id: doc._id.toString(),
                    title: nameOf(doc),
                    subtitle: "Customer account",
                    href: "/platform/audit",
                });
            }
        }

        return {
            viewer: {
                id: staff.id,
                name: staff.name ?? null,
                role: staff.role,
            },
            query,
            entries: entries.slice(0, search_results_limit),
            pendingKinds: ["lead", "review", "app", "mproj", "cr"],
        };
    }
}

export const searchService = new SearchService();
