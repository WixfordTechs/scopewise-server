import { Router } from "express";
import { createHealthRouter } from "@modules/health/health.controller.js";
import { createUserAuthRouter } from "@modules/user-auth/routes/user-auth.routes.js";
import { createStaffAuthRouter } from "@modules/staff-auth/routes/staff-auth.routes.js";
import { createStaffManagementRouter } from "@modules/staff-auth/routes/staff-management.routes.js";
import { createStaffUserRouter } from "@modules/staff-auth/routes/staff-user.routes.js";
import { createOverviewRouter } from "@modules/overview/routes/overview.routes.js";
import { createSettingsRouter } from "@modules/settings/routes/settings.routes.js";
import { createNotificationsRouter } from "@modules/notifications/routes/notifications.routes.js";
import { createSearchRouter } from "@modules/search/routes/search.routes.js";
import { createReviewRouter } from "@modules/review/routes/review.routes.js";
import { createVerificationRouter } from "@modules/verification/routes/verification.routes.js";
import { createLibraryRouter } from "@modules/library/routes/library.routes.js";
import { createRateCardRouter } from "@modules/rates/routes/rate-card.routes.js";
import { createEstimateRouter } from "@modules/estimate/routes/estimate.routes.js";

/**
 * Root router. Every feature module mounts its router here under `/api/v1`
 * (or at the root for operational endpoints like health).
 */
const router = Router();

router.use("/health", createHealthRouter());

const v1 = Router();
v1.use("/auth", createUserAuthRouter());
v1.use("/staff/auth", createStaffAuthRouter());
v1.use("/staff", createStaffManagementRouter());
v1.use("/staff", createOverviewRouter());
v1.use("/staff", createSettingsRouter());
v1.use("/staff", createNotificationsRouter());
v1.use("/staff", createSearchRouter());
v1.use("/staff", createReviewRouter());
v1.use("/staff", createVerificationRouter());
v1.use("/staff", createLibraryRouter());
v1.use("/staff", createRateCardRouter());
v1.use("/staff", createEstimateRouter());
v1.use("/staff/users", createStaffUserRouter());
router.use("/api/v1", v1);

export { router as apiRouter };
