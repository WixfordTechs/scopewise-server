import { Types } from "mongoose";
import type { ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, InvalidIdError, NotFoundError } from "@shared/errors/app.error.js";
import { cursorMeta, decodeCursor, encodeCursor } from "@shared/http/pagination.js";
import { withTransaction } from "@shared/database/transaction.js";
import type { AuthenticatedStaff } from "@modules/staff-auth/types/staff-auth.types.js";
import {
    userRepository,
    type UserRepository,
} from "@modules/user-auth/repositories/user.repository.js";
import {
    userRoleRepository,
    type UserRoleRepository,
} from "@modules/user-auth/repositories/user-role.repository.js";
import {
    userSessionService,
    type UserSessionService,
} from "@modules/user-auth/services/user-session.service.js";
import type { UserDoc } from "@modules/user-auth/models/user.model.js";
import type {
    DeleteCustomerInput,
    StaffCustomer,
    StaffCustomerList,
    StaffCustomerQuery,
    SuspendCustomerInput,
    ReinstateCustomerInput,
} from "@modules/user-auth/user-moderation.schemas.js";
import { userDataService } from "@modules/user-auth/services/user-data.service.js";

/**
 * Staff-side customer account status (M6-T08).
 *
 * X-AUTH-05 (approved 2026-12-14) is the whole policy: suspension is **reversible**, staff may suspend
 * and unsuspend **with a reason**, and it is **audited**. A suspended account already cannot sign in —
 * the session and login paths re-check `status` on every request (AUTH-12) — so this service only has
 * to change the status, end the live sessions so the change is immediate, and write the audit event.
 *
 * Not here on purpose: deletion. X-AUTH-05 keeps it blocked until DS-11 decides what an erasure must
 * remove, and a delete path that ships early is a data-protection incident waiting to happen.
 */
export class UserModerationService {
    constructor(
        private readonly users: UserRepository = userRepository,
        private readonly roles: UserRoleRepository = userRoleRepository,
        private readonly sessions: UserSessionService = userSessionService,
        private readonly audit: AuditService = auditService,
    ) {}

    /** Accounts a suspended/erased customer must never be exposed through: staff see the truth. */
    public async list(
        staff: AuthenticatedStaff,
        query: StaffCustomerQuery,
    ): Promise<StaffCustomerList> {
        const after = query.cursor
            ? decodeCursor(query.cursor, ["createdAt", "id"] as const)
            : undefined;

        // The role filter is resolved to ids first, because `users` never stores the role (UA-02).
        const roleIds = query.role ? await this.idsForRole(query.role) : undefined;

        const { items, hasNext } = await this.users.listPage(
            {
                ...(query.status && { status: query.status }),
                ...(query.q && { q: query.q }),
                ...(roleIds && { roleIds }),
            },
            {
                limit: query.limit,
                order: query.order,
                ...(after && {
                    after: {
                        createdAt: new Date(after.createdAt),
                        id: toObjectId(String(after.id), "cursor"),
                    },
                }),
            },
        );

        const rows = await Promise.all(items.map((doc) => this.toCustomer(doc)));
        const last = items.at(-1);

        return {
            viewer: { id: staff.id, name: staff.name ?? null, role: staff.role },
            items: rows,
            meta: cursorMeta(query, {
                items: rows,
                hasNext,
                cursor:
                    hasNext && last
                        ? encodeCursor({
                              createdAt: last.createdAt.toISOString(),
                              id: last._id.toString(),
                          })
                        : null,
            }),
        };
    }

    public async detail(id: string): Promise<StaffCustomer> {
        const doc = await this.users.findById(toObjectId(id, "userId"));
        if (!doc) throw new NotFoundError("That account no longer exists.");
        return this.toCustomer(doc);
    }

    /** X-AUTH-05: suspend with a reason, end the sessions, audit the decision. */
    public suspend(
        staff: AuthenticatedStaff,
        id: string,
        input: SuspendCustomerInput,
    ): Promise<StaffCustomer> {
        return this.transition(staff, id, "suspend", input.reason);
    }

    /** The reverse edge. Reinstating restores the status the account had before it was suspended. */
    public reinstate(
        staff: AuthenticatedStaff,
        id: string,
        input: ReinstateCustomerInput,
    ): Promise<StaffCustomer> {
        return this.transition(staff, id, "reinstate", input.reason);
    }

    /** M4-T13 + DS-11: erase an account now, through the same module erase steps a self-service deletion runs. */
    public async delete(
        staff: AuthenticatedStaff,
        id: string,
        input: DeleteCustomerInput,
    ): Promise<StaffCustomer> {
        const userId = toObjectId(id, "userId");
        await userDataService.eraseByStaff(staff.id, userId.toString(), input.reason);
        const doc = await this.users.findById(userId);
        if (!doc) throw new NotFoundError("That account no longer exists.");
        return this.toCustomer(doc);
    }

    /**
     * Suspend inside a transaction the caller already owns, so a marketplace flag decision and the suspension
     * commit or roll back together (P6 M-03).
     */
    public suspendWithin(
        staff: AuthenticatedStaff,
        id: string,
        reason: string,
        session: ClientSession,
    ): Promise<StaffCustomer> {
        return this.transition(staff, id, "suspend", reason, session);
    }

    private async transition(
        staff: AuthenticatedStaff,
        id: string,
        action: "suspend" | "reinstate",
        reason: string,
        outer?: ClientSession,
    ): Promise<StaffCustomer> {
        const userId = toObjectId(id, "userId");
        const run = outer
            ? <T>(work: (s: ClientSession) => Promise<T>) => work(outer)
            : withTransaction;

        const updated = await run(async (session: ClientSession) => {
            const target = await this.users.findById(userId, undefined, { session });
            if (!target) throw new NotFoundError("That account no longer exists.");

            if (action === "suspend") {
                if (target.status === "suspended") {
                    throw new ConflictError("That account is already suspended.");
                }
                if (target.status === "deleted") {
                    // An erased account has nothing left to suspend, and re-activating it would
                    // resurrect a record whose owner asked for erasure.
                    throw new ConflictError(
                        "That account has been erased and cannot be suspended.",
                    );
                }
            } else if (target.status !== "suspended") {
                throw new ConflictError("Only a suspended account can be reinstated.");
            }

            const toStatus = action === "suspend" ? "suspended" : restorableStatus(target);

            const doc = await this.users.updateById(
                userId,
                action === "suspend"
                    ? {
                          $set: {
                              status: toStatus,
                              suspendedAt: new Date(),
                              suspensionReason: reason,
                          },
                      }
                    : {
                          $set: { status: toStatus },
                          $unset: { suspendedAt: "", suspensionReason: "" },
                      },
                { session },
            );
            if (!doc) throw new NotFoundError("That account no longer exists.");

            // AUTH-12: status is re-checked per request, and this removes the window where an
            // already-open session would keep working until it expires on its own.
            const revokedSessions =
                action === "suspend"
                    ? await this.sessions.revokeAllForUser(userId, "suspended", { session })
                    : 0;

            await this.audit.record(
                {
                    event: action === "suspend" ? "user.suspended" : "user.reinstated",
                    actorId: staff.id,
                    targetType: "user",
                    targetId: userId,
                    metadata: {
                        changedFields: ["status"],
                        fromStatus: target.status,
                        toStatus,
                        ...(action === "suspend" && { revokedSessions }),
                        reason,
                    },
                },
                { session },
            );

            return doc;
        });

        return this.toCustomer(updated);
    }

    /** Ids of the users holding a role, for the list filter. */
    private async idsForRole(role: "client" | "agency"): Promise<readonly Types.ObjectId[]> {
        const rows = await this.roles.findMany({ role });
        return rows.map((row) => row.userId);
    }

    private async toCustomer(doc: UserDoc): Promise<StaffCustomer> {
        const roles = await this.roles.rolesOf(doc._id);
        return {
            id: doc._id.toString(),
            email: doc.email,
            name: doc.name,
            status: doc.status,
            roles,
            emailVerified: Boolean(doc.emailVerifiedAt),
            createdAt: doc.createdAt.toISOString(),
            lastLoginAt: doc.lastLoginAt ? doc.lastLoginAt.toISOString() : null,
            suspendedAt: doc.suspendedAt ? doc.suspendedAt.toISOString() : null,
            suspensionReason: doc.suspensionReason ?? null,
            deletionScheduledAt: doc.deletionScheduledAt
                ? doc.deletionScheduledAt.toISOString()
                : null,
        };
    }
}

/**
 * What status comes back after a suspension.
 *
 * An account that never verified its email goes back to `pending`, not `active`: reinstating must not
 * hand out a verified-looking account. Anything else returns to `active`.
 */
const restorableStatus = (doc: UserDoc): UserDoc["status"] =>
    doc.emailVerifiedAt ? "active" : "pending";

const toObjectId = (value: string, label: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new InvalidIdError(`${label} is not a valid id`);
    return new Types.ObjectId(value);
};

export const userModerationService = new UserModerationService();
