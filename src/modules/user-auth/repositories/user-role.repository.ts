import type { Types } from "mongoose";
import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import { UserRoleModel, type UserRoleDoc } from "@modules/user-auth/models/user-role.model.js";
import type { UserRole } from "@modules/user-auth/constants/user-auth.constants.js";

export class UserRoleRepository extends BaseRepository<UserRoleDoc> {
    constructor() {
        super(UserRoleModel);
    }

    public async rolesOf(
        userId: Types.ObjectId,
        options: RepositoryOptions = {},
    ): Promise<UserRole[]> {
        const rows = await this.findMany({ userId }, { sort: "createdAt", ...options });
        return rows.map((row) => row.role);
    }
}

export const userRoleRepository = new UserRoleRepository();
