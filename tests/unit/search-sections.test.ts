import { describe, expect, it } from "vitest";
import {
    role_permissions,
    staff_roles,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import {
    all_staff,
    pendingKinds,
    search_sections,
    searchPattern,
    visibleSections,
} from "@modules/search/search.sections.js";

/**
 * M4-T05 section registry.
 *
 * The registry is the single place that decides what is searchable and who may see
 * it. These checks run in `pnpm verify` (the behavioural suite needs MongoDB), so a
 * new section cannot be added with a missing or accidental audience.
 */

describe("search section registry", () => {
    it("declares every kind exactly once", () => {
        const kinds = search_sections.map((section) => section.kind);
        expect(new Set(kinds).size).toBe(kinds.length);
    });

    it("gives every section an explicit audience", () => {
        for (const section of search_sections) {
            const audience = section.audience;
            const explicit =
                audience === all_staff ||
                (Array.isArray(audience) &&
                    audience.length > 0 &&
                    audience.every((permission) => typeof permission === "string"));
            expect(explicit, `${section.kind} has no explicit audience`).toBe(true);
        }
    });

    it("only lets an available section query the database", () => {
        for (const section of search_sections) {
            if (section.available) {
                expect(section.search, `${section.kind} is available but has no query`).toBeTypeOf(
                    "function",
                );
            } else {
                expect(
                    section.search,
                    `${section.kind} is planned but queries anyway`,
                ).toBeUndefined();
            }
        }
    });

    it("reports exactly the planned kinds as pending", () => {
        const planned = search_sections
            .filter((section) => !section.available)
            .map((section) => section.kind);
        expect([...pendingKinds()].sort()).toEqual([...planned].sort());
        expect(pendingKinds()).not.toContain("staff");
        expect(pendingKinds()).not.toContain("user");
    });

    it("never exposes a section to a role that lacks every listed permission", () => {
        for (const role of staff_roles) {
            const visible = visibleSections(role).map((section) => section.kind);
            for (const section of search_sections) {
                const audience = section.audience;
                const allowed =
                    audience === all_staff ||
                    audience.some((permission) => role_permissions[role].includes(permission));
                if (!allowed) {
                    expect(visible, `${role} can see ${section.kind}`).not.toContain(section.kind);
                }
            }
        }
    });

    it("matches the approved SA-16 matrix for today's sections", () => {
        expect(visibleSections("admin").map((s) => s.kind)).toEqual([
            "staff",
            "user",
            "review",
            "app",
            "lead",
            "mproj",
            "bid",
            "cr",
            "dispute",
        ]);
        // Analyst holds review/vet/library only: the two queues, and no identity or ops section.
        expect(visibleSections("analyst").map((s) => s.kind)).toEqual(["review", "app"]);
        expect(visibleSections("finance")).toEqual([]);
        // Support holds moderate + crm: the CRM and moderation sections only.
        expect(visibleSections("support").map((s) => s.kind)).toEqual([
            "lead",
            "mproj",
            "bid",
            "cr",
            "dispute",
        ]);
    });

    it("has no remaining planned kinds — every domain section is live", () => {
        expect(pendingKinds()).toEqual([]);
    });

    it("escapes user input so a query can never become a regex", () => {
        expect(searchPattern("a.b*c(").source).toBe("a\\.b\\*c\\(");
        expect(searchPattern("a.b*c(").test("axbxc(")).toBe(false);
        expect(searchPattern("a.b*c(").test("a.b*c(")).toBe(true);
    });
});
