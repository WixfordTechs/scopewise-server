import { Router } from "express";
import { staff_router_mounts } from "@routes/staff-routers.js";
import { createHealthRouter } from "@modules/health/health.controller.js";
import { createUserAuthRouter } from "@modules/user-auth/routes/user-auth.routes.js";

/**
 * Root router. Every feature module mounts its router here under `/api/v1`
 * (or at the root for operational endpoints like health).
 */
const router = Router();

router.use("/health", createHealthRouter());

const v1 = Router();
v1.use("/auth", createUserAuthRouter());
for (const { mount, create } of staff_router_mounts) v1.use(`/staff${mount}`, create());
router.use("/api/v1", v1);

export { router as apiRouter };
