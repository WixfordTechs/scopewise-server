import type { Types, ClientSession } from "mongoose";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";

const ids = (values: readonly (Types.ObjectId | null | undefined)[]): Types.ObjectId[] => {
    const seen = new Map<string, Types.ObjectId>();
    for (const v of values) if (v) seen.set(v.toString(), v);
    return [...seen.values()];
};

/** Display names for customers (by user id) and agencies (by user id), read inside the caller's session. */
export const loadNames = async (
    userIds: readonly (Types.ObjectId | null | undefined)[],
    agencyIds: readonly (Types.ObjectId | null | undefined)[],
    session?: ClientSession,
) => {
    const sx = session ?? null;
    const [users, agencies] = await Promise.all([
        UserModel.find({ _id: { $in: ids(userIds) } })
            .select({ name: 1 })
            .session(sx)
            .lean()
            .exec(),
        AgencyProfileModel.find({ userId: { $in: ids(agencyIds) } })
            .select({ userId: 1, agencyName: 1 })
            .session(sx)
            .lean()
            .exec(),
    ]);
    const user = new Map(users.map((u) => [u._id.toString(), u.name]));
    const agency = new Map(agencies.map((a) => [a.userId.toString(), a.agencyName]));
    return {
        user: (id: Types.ObjectId | null | undefined): string =>
            (id ? user.get(id.toString()) : undefined) ?? "Unknown",
        agency: (id: Types.ObjectId | null | undefined): string =>
            (id ? agency.get(id.toString()) : undefined) ?? "Unnamed agency",
    };
};
