import { BaseRepository, type RepositoryOptions } from "@repositories/base.repository.js";
import { StaffModel, type StaffDoc } from "@modules/staff-auth/models/staff.model.js";

export class StaffRepository extends BaseRepository<StaffDoc> {
    constructor() {
        super(StaffModel);
    }

    public findByEmail(email: string, options: RepositoryOptions = {}): Promise<StaffDoc | null> {
        return this.findOne({ email }, undefined, options);
    }

    public findByEmailWithPassword(
        email: string,
        options: RepositoryOptions = {},
    ): Promise<StaffDoc | null> {
        return this.findOne({ email }, "+passwordHash", options);
    }

    public findByIdWithPassword(
        id: string,
        options: RepositoryOptions = {},
    ): Promise<StaffDoc | null> {
        return this.findById(id, "+passwordHash", options);
    }

    /** Writing every active admin makes concurrent demotions conflict instead of both passing the guard. */
    public async lockActiveAdmins(options: RepositoryOptions = {}): Promise<void> {
        await this.updateMany(
            { role: "admin", status: "active" },
            { $set: { updatedAt: new Date() } },
            options,
        );
    }

    public countActiveAdminsExcept(
        id: StaffDoc["_id"],
        options: RepositoryOptions = {},
    ): Promise<number> {
        return this.count({ role: "admin", status: "active", _id: { $ne: id } }, options);
    }

    public countByStatusAndRole(
        status: StaffDoc["status"],
        role: StaffDoc["role"],
        options: RepositoryOptions = {},
    ): Promise<number> {
        return this.count({ status, role }, options);
    }
}

export const staffRepository = new StaffRepository();
