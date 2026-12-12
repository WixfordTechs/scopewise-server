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

    public countByStatusAndRole(
        status: StaffDoc["status"],
        role: StaffDoc["role"],
        options: RepositoryOptions = {},
    ): Promise<number> {
        return this.count({ status, role }, options);
    }
}

export const staffRepository = new StaffRepository();
