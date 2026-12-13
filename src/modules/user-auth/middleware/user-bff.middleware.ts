import type { RequestHandler } from "express";
import { env } from "@config/env.js";
import { createBffGuard } from "@shared/security/bff.guard.js";

export const user_bff_key_header = "x-user-bff-key";
export const user_bff_client_ip_header = "x-user-client-ip";
export const user_bff_user_agent_header = "x-user-user-agent";

/** Customer auth routes are reachable only through the web BFF. */
export const requireUserBff = (): RequestHandler =>
    createBffGuard({
        secret: () => env.USER_BFF_SECRET,
        keyHeader: user_bff_key_header,
        ipHeader: user_bff_client_ip_header,
        userAgentHeader: user_bff_user_agent_header,
        notConfiguredMessage: "Customer authentication is not configured",
        assign: (req, client) => {
            req.customerClient = client;
        },
        audience: "user",
    });
