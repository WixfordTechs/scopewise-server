import type { NextFunction, Request, Response } from "express";
import { describe, expect, it, vi } from "vitest";
import { ForbiddenError, NotFoundError, UnauthorizedError } from "@shared/errors/app.error.js";
import {
    assertCanActFor,
    canActFor,
    hasRole,
    requireRole,
    requireUserRole,
} from "@modules/user-auth/policy/customer-policy.js";
import type { AuthenticatedUser } from "@modules/user-auth/types/user-auth.types.js";

const user = (roles: AuthenticatedUser["roles"], id = "u1"): AuthenticatedUser => ({
    id,
    email: "a@example.com",
    name: "A",
    roles,
    sessionId: "s1",
    persistent: false,
    sessionExpiresAt: new Date(),
    idleExpiresAt: new Date(),
});

describe("customer policy", () => {
    it("checks roles", () => {
        expect(hasRole(user(["client"]), "client")).toBe(true);
        expect(hasRole(user(["client"]), "agency")).toBe(false);
        expect(hasRole(user(["client"]), "agency", "client")).toBe(true);
        expect(() => requireRole(user(["client"]), "agency")).toThrow(ForbiddenError);
    });

    it("lets only the owner act, and hides other people's records as not found", () => {
        expect(canActFor(user(["client"], "u1"), "u1")).toBe(true);
        expect(canActFor(user(["agency"], "u1"), "u2")).toBe(false);
        expect(() => assertCanActFor(user(["client"], "u1"), "u2")).toThrow(NotFoundError);
        expect(() => assertCanActFor(user(["client"], "u1"), "u1")).not.toThrow();
    });

    it("guards a route by role", () => {
        const next = vi.fn() as unknown as NextFunction;
        const run = (customer?: AuthenticatedUser) =>
            requireUserRole("agency")({ customer } as Request, {} as Response, next);

        run(user(["agency"]));
        expect(next).toHaveBeenLastCalledWith();
        run(user(["client"]));
        expect(next).toHaveBeenLastCalledWith(expect.any(ForbiddenError));
        run(undefined);
        expect(next).toHaveBeenLastCalledWith(expect.any(UnauthorizedError));
    });
});
