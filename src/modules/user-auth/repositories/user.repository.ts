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
}

export const userRepository = new UserRepository();
