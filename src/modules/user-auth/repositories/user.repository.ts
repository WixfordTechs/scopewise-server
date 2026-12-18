import type { Types } from "mongoose";
import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";

export class UserRepository extends BaseRepository<UserDoc> {
    constructor() {
        super(UserModel);
    }

    public findByEmail(email: string, options: RepositoryOptions = {}): Promise<UserDoc | null> {
        return this.findOne({ email: email.trim().toLowerCase() }, undefined, options);
    }

    public findByGoogleSubject(subject: string): Promise<UserDoc | null> {
        return this.findOne({ googleSubject: subject });
    }

    /** Includes the password hash, which is otherwise never selected. */
    public findByEmailWithPassword(email: string): Promise<UserDoc | null> {
        return this.findOne({ email: email.trim().toLowerCase() }, "+passwordHash");
    }

    /**
     * One cursor page for staff account management (M6-T08).
     *
     * Same seek pattern as the review queue and the approved N-DATA-02 order: `createdAt` with an
     * `_id` tie-breaker, so a cursor can never repeat or skip a row when two share a timestamp.
     */
    public async listPage(
        filters: {
            readonly status?: string;
            readonly q?: string;
            readonly roleIds?: readonly Types.ObjectId[];
        },
        options: {
            readonly limit: number;
            readonly order: "asc" | "desc";
            readonly after?: { readonly createdAt: Date; readonly id: Types.ObjectId };
        },
    ): Promise<{ readonly items: readonly UserDoc[]; readonly hasNext: boolean }> {
        const order = options.order === "asc" ? 1 : -1;
        const conditions: Record<string, unknown>[] = [];

        if (filters.status) conditions.push({ status: filters.status });
        if (filters.q) {
            // Email prefix only: a substring search over an address is a data-mining tool, not support.
            const escaped = filters.q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
            conditions.push({ email: new RegExp(`^${escaped}`, "i") });
        }
        if (filters.roleIds) conditions.push({ _id: { $in: filters.roleIds } });

        if (options.after) {
            const operator = options.order === "asc" ? "$gt" : "$lt";
            const { createdAt, id } = options.after;
            conditions.push({
                $or: [
                    { createdAt: { [operator]: createdAt } },
                    { createdAt, _id: { [operator]: id } },
                ],
            });
        }

        // One extra row: its presence is `hasNext`, so no second count query is needed.
        const rows = await UserModel.find(conditions.length > 0 ? { $and: conditions } : {})
            .sort({ createdAt: order, _id: order })
            .limit(options.limit + 1)
            .exec();

        return { items: rows.slice(0, options.limit), hasNext: rows.length > options.limit };
    }
}

export const userRepository = new UserRepository();
