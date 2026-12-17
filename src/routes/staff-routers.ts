import type { Router } from "express";
import { createStaffAuthRouter } from "@modules/staff-auth/routes/staff-auth.routes.js";
import { createStaffManagementRouter } from "@modules/staff-auth/routes/staff-management.routes.js";
import { createStaffUserRouter } from "@modules/staff-auth/routes/staff-user.routes.js";
import { createOverviewRouter } from "@modules/overview/routes/overview.routes.js";
import { createSettingsRouter } from "@modules/settings/routes/settings.routes.js";
import { createCalendarRouter } from "@modules/calendar/routes/calendar.routes.js";
import { createNotificationsRouter } from "@modules/notifications/routes/notifications.routes.js";
import { createSearchRouter } from "@modules/search/routes/search.routes.js";
import { createReviewRouter } from "@modules/review/routes/review.routes.js";
import { createDocumentsRouter } from "@modules/documents/documents.routes.js";
import { createVerificationRouter } from "@modules/verification/routes/verification.routes.js";
import { createLibraryRouter } from "@modules/library/routes/library.routes.js";
import { createAiRouter } from "@modules/ai/routes/ai.routes.js";
import { createEstimateRulesRouter } from "@modules/estimate/routes/estimate-rules.routes.js";
import { createRateCardRouter } from "@modules/rates/routes/rate-card.routes.js";
import { createCrmRouter } from "@modules/crm/routes/crm.routes.js";
import { createMarketplaceRouter } from "@modules/marketplace/routes/marketplace.routes.js";
import { createDeliveryRouter } from "@modules/delivery/routes/delivery.routes.js";
import { createMoneyRouter } from "@modules/money/routes/money.routes.js";
import { createEstimateRouter } from "@modules/estimate/routes/estimate.routes.js";

/**
 * Every router mounted under `/api/v1/staff`, in mount order.
 *
 * This is the **only** place a staff router is listed. The server mounts from it, and the route
 * registry and authorization-matrix tests read it too, so a new module cannot be mounted while
 * the "documented routes equal mounted routes" assertion silently checks an older list.
 * `mount` is relative to `/staff`.
 */
export interface StaffRouterMount {
    readonly mount: string;
    readonly create: () => Router;
}

export const staff_router_mounts: readonly StaffRouterMount[] = [
    { mount: "/auth", create: createStaffAuthRouter },
    { mount: "", create: createStaffManagementRouter },
    { mount: "", create: createOverviewRouter },
    { mount: "", create: createSettingsRouter },
    { mount: "", create: createCalendarRouter },
    { mount: "", create: createNotificationsRouter },
    { mount: "", create: createSearchRouter },
    { mount: "", create: createReviewRouter },
    { mount: "", create: createDocumentsRouter },
    { mount: "", create: createVerificationRouter },
    { mount: "", create: createLibraryRouter },
    { mount: "", create: createRateCardRouter },
    { mount: "", create: createEstimateRulesRouter },
    { mount: "", create: createAiRouter },
    { mount: "", create: createEstimateRouter },
    { mount: "", create: createCrmRouter },
    { mount: "", create: createMarketplaceRouter },
    { mount: "", create: createDeliveryRouter },
    { mount: "", create: createMoneyRouter },
    { mount: "/users", create: createStaffUserRouter },
];
