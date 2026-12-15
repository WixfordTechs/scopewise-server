import { describe, expect, it } from "vitest";
import { staff_endpoints, type StaffEndpoint } from "@modules/staff-auth/staff-auth.endpoints.js";
import { createStaffAuthRouter } from "@modules/staff-auth/routes/staff-auth.routes.js";
import { createStaffManagementRouter } from "@modules/staff-auth/routes/staff-management.routes.js";
import { createOverviewRouter } from "@modules/overview/routes/overview.routes.js";
import { createSettingsRouter } from "@modules/settings/routes/settings.routes.js";
import { createNotificationsRouter } from "@modules/notifications/routes/notifications.routes.js";
import { createSearchRouter } from "@modules/search/routes/search.routes.js";
import { createReviewRouter } from "@modules/review/routes/review.routes.js";
import { createVerificationRouter } from "@modules/verification/routes/verification.routes.js";
import { createLibraryRouter } from "@modules/library/routes/library.routes.js";
import { createRateCardRouter } from "@modules/rates/routes/rate-card.routes.js";
import { createEstimateRouter } from "@modules/estimate/routes/estimate.routes.js";
import { createStaffUserRouter } from "@modules/staff-auth/routes/staff-user.routes.js";

/**
 * Registry ↔ mounted routes, without a database.
 *
 * The same assertion exists in `tests/db/staff-authorization-matrix.db.test.ts`, but
 * that suite needs a replica set, so it does not run in CI's unit/integration pass.
 * A route mounted without a registry entry (no `access`, no idempotency scope, no
 * audit declaration, no OpenAPI entry) would therefore reach production unseen. This
 * copy runs in `pnpm verify`.
 */

interface Layer {
    readonly route?: { readonly path: string; readonly methods: Record<string, boolean> };
}

const collect = (router: { stack: unknown[] }, base: string): string[] =>
    (router.stack as Layer[]).flatMap((layer) =>
        layer.route
            ? Object.keys(layer.route.methods).map(
                  (method) => `${method.toUpperCase()} ${base}${layer.route?.path ?? ""}`,
              )
            : [],
    );

const mountedRoutes = (): string[] =>
    [
        ...collect(createStaffAuthRouter(), "/auth"),
        ...collect(createStaffManagementRouter(), ""),
        ...collect(createOverviewRouter(), ""),
        ...collect(createSettingsRouter(), ""),
        ...collect(createNotificationsRouter(), ""),
        ...collect(createSearchRouter(), ""),
        ...collect(createReviewRouter(), ""),
        ...collect(createVerificationRouter(), ""),
        ...collect(createLibraryRouter(), ""),
        ...collect(createRateCardRouter(), ""),
        ...collect(createEstimateRouter(), ""),
        ...collect(createStaffUserRouter(), "/users"),
    ].sort();

const documentedRoutes = (): string[] =>
    staff_endpoints
        .map(
            (endpoint) =>
                `${endpoint.method.toUpperCase()} ${endpoint.path.replace(/\{(\w+)\}/g, ":$1")}`,
        )
        .sort();

const label = (endpoint: StaffEndpoint): string =>
    `${endpoint.method.toUpperCase()} ${endpoint.path}`;

describe("staff route registry (CI, no database)", () => {
    it("mounts exactly the documented staff routes", () => {
        expect(documentedRoutes()).toEqual(mountedRoutes());
    });

    it("has no duplicate registry entries", () => {
        const labels = staff_endpoints.map(label);
        expect(new Set(labels).size).toBe(labels.length);
    });

    it("declares access, and idempotency plus audit for every mutation", () => {
        for (const endpoint of staff_endpoints) {
            expect(endpoint.access, `${label(endpoint)} has no access rule`).toBeDefined();
            if (endpoint.method === "get") continue;
            expect(
                endpoint.idempotency,
                `${label(endpoint)} has no idempotency scope`,
            ).toBeDefined();
            expect(endpoint.audit, `${label(endpoint)} has no audit scope`).toBeDefined();
        }
    });

    it("documents every mounted route in OpenAPI", async () => {
        const { buildOpenApiDocument } = await import("@routes/docs.routes.js");
        const paths = Object.keys(buildOpenApiDocument().paths ?? {});
        for (const endpoint of staff_endpoints) {
            const path = `/api/v1/staff${endpoint.path.replace(/\{(\w+)\}/g, "{$1}")}`;
            expect(paths, `${label(endpoint)} is not in the OpenAPI document`).toContain(path);
        }
    });
});
