import { Router } from "express";
import { asyncHandler } from "@utils/async.handler.js";
import { SearchController } from "@modules/search/controllers/search.controller.js";
import { requireBff } from "@modules/staff-auth/middleware/staff-bff.middleware.js";
import { authenticateStaff } from "@modules/staff-auth/middleware/staff-authenticate.middleware.js";

/**
 * Admin global search (M4-T05 skeleton).
 *
 * Session-scoped: any signed-in staff member may search, but each result
 * section is permission-gated inside the service (staff section needs
 * `staff`/`settings`, customer section needs `audit`). A caller without a
 * permission receives no section — no metadata leaks through counts.
 */
export const createSearchRouter = (): Router => {
    const router = Router();

    router.get("/search", requireBff(), authenticateStaff(), asyncHandler(SearchController.search));

    return router;
};
