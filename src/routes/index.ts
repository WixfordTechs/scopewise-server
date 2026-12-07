import { Router } from "express";
import { createHealthRouter } from "@modules/health/health.controller.js";

/**
 * Root router. Every feature module mounts its router here under `/api/v1`
 * (or at the root for operational endpoints like health).
 */
const router = Router();

router.use("/health", createHealthRouter());

/**
 * API v1 namespace.
 *
 *   router.use("/api/v1", createAuthRouter());
 */
router.use("/api/v1", Router());

export { router as apiRouter };
