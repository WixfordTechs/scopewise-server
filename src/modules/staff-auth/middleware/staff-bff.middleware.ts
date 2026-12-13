import type { RequestHandler } from "express";
import { env } from "@config/env.js";
import { createBffGuard } from "@shared/security/bff.guard.js";

export const bff_key_header = "x-staff-bff-key";
export const bff_client_ip_header = "x-staff-client-ip";
export const bff_user_agent_header = "x-staff-user-agent";

/** Staff routes are reachable only through the admin BFF. */
export const requireBff = (): RequestHandler =>
    createBffGuard({
        secret: () => env.STAFF_BFF_SECRET,
        keyHeader: bff_key_header,
        ipHeader: bff_client_ip_header,
        userAgentHeader: bff_user_agent_header,
        notConfiguredMessage: "Staff authentication is not configured",
        assign: (req, client) => {
            req.staffClient = client;
        },
        audience: "staff",
    });
