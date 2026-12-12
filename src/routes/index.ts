import { Router } from "express";
import { createHealthRouter } from "@modules/health/health.controller.js";
import { createStaffAuthRouter } from "@modules/staff-auth/routes/staff-auth.routes.js";

/**
 * Root router. Every feature module mounts its router here under `/api/v1`
 * (or at the root for operational endpoints like health).
 */
const router = Router();

router.use("/health", createHealthRouter());

const v1 = Router();
v1.use("/staff/auth", createStaffAuthRouter());
router.use("/api/v1", v1);

export { router as apiRouter };
