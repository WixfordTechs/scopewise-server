import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { UnauthorizedError } from "@shared/errors/app.error.js";
import type { UserDoc, UserPreferences } from "@modules/user-auth/models/user.model.js";
import {
    userRepository,
    type UserRepository,
} from "@modules/user-auth/repositories/user.repository.js";
import {
    userRoleRepository,
    type UserRoleRepository,
} from "@modules/user-auth/repositories/user-role.repository.js";
import type { UpdateProfileInput } from "@modules/user-auth/validations/user-auth.validation.js";

export const default_preferences = {
    language: "en",
    timezone: "UTC",
    weekStart: "mon",
    notifications: { productUpdates: true, marketing: false },
} as const;

export interface ProfileView {
    readonly id: string;
    readonly email: string;
    readonly name: string;
    readonly phone: string | null;
    readonly roles: readonly string[];
    readonly hasPassword: boolean;
    readonly hasGoogle: boolean;
    readonly createdAt: Date;
    readonly deletionScheduledAt: Date | null;
    readonly preferences: {
        readonly language: string;
        readonly outputLanguage: string;
        readonly timezone: string;
        readonly weekStart: string;
        readonly notifications: { readonly productUpdates: boolean; readonly marketing: boolean };
    };
}

const toPreferences = (stored: UserPreferences | undefined): ProfileView["preferences"] => {
    const language = stored?.language ?? default_preferences.language;
    return {
        language,
        outputLanguage: stored?.outputLanguage ?? language,
        timezone: stored?.timezone ?? default_preferences.timezone,
        weekStart: stored?.weekStart ?? default_preferences.weekStart,
        notifications: {
            productUpdates:
                stored?.notifications?.productUpdates ??
                default_preferences.notifications.productUpdates,
            marketing:
                stored?.notifications?.marketing ?? default_preferences.notifications.marketing,
        },
    };
};

export class UserProfileService {
    constructor(
        private readonly users: UserRepository = userRepository,
        private readonly roles: UserRoleRepository = userRoleRepository,
        private readonly audit: AuditService = auditService,
    ) {}

    public async get(userId: string): Promise<ProfileView> {
        const user = await this.users.findOne({ _id: userId }, "+passwordHash");
        if (user?.status !== "active") throw new UnauthorizedError("Authentication required");
        return this.view(user);
    }

    /** Changes only what was sent. The email address is not editable here (UA-22). */
    public async update(userId: string, input: UpdateProfileInput): Promise<ProfileView> {
        const set: Record<string, unknown> = {};
        const unset: Record<string, ""> = {};
        const fields: string[] = [];

        if (input.name !== undefined) {
            set.name = input.name;
            fields.push("name");
        }
        if (input.phone !== undefined) {
            if (input.phone === null) unset.phone = "";
            else set.phone = input.phone;
            fields.push("phone");
        }
        for (const [key, value] of Object.entries(input.preferences ?? {})) {
            if (key === "notifications") {
                for (const [flag, on] of Object.entries(value as Record<string, boolean>)) {
                    set[`preferences.notifications.${flag}`] = on;
                    fields.push(`preferences.notifications.${flag}`);
                }
            } else if (value === null) {
                unset[`preferences.${key}`] = "";
                fields.push(`preferences.${key}`);
            } else {
                set[`preferences.${key}`] = value;
                fields.push(`preferences.${key}`);
            }
        }

        await this.get(userId);
        await withTransaction(async (session) => {
            const update = {
                ...(Object.keys(set).length > 0 && { $set: set }),
                ...(Object.keys(unset).length > 0 && { $unset: unset }),
            };
            const { modifiedCount } = await this.users.updateMany(
                { _id: userId, status: "active" },
                update,
                { session },
            );
            if (modifiedCount === 0) return;
            await this.audit.record(
                {
                    event: "user.profile_updated",
                    actorId: userId,
                    targetType: "user",
                    targetId: userId,
                    metadata: { fields },
                },
                { session },
            );
        });
        return this.get(userId);
    }

    private async view(user: UserDoc): Promise<ProfileView> {
        return {
            id: user._id.toString(),
            email: user.email,
            name: user.name,
            phone: user.phone ?? null,
            roles: await this.roles.rolesOf(user._id),
            hasPassword: Boolean(user.passwordHash),
            hasGoogle: Boolean(user.googleSubject),
            createdAt: user.createdAt,
            deletionScheduledAt: user.deletionScheduledAt ?? null,
            preferences: toPreferences(user.preferences),
        };
    }
}

export const userProfileService = new UserProfileService();
