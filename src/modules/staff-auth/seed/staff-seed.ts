import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { StaffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import {
    hashPassword,
    passwordPolicyIssues,
} from "@modules/staff-auth/services/password.service.js";

export const seed_staff: readonly { email: string; name: string; role: StaffRole }[] = [
    { email: "admin.wixford@gmail.test", name: "Admin Wixford", role: "admin" },
    { email: "analyst.wixford@gmail.test", name: "Analyst Wixford", role: "analyst" },
    { email: "finance.wixford@gmail.test", name: "Finance Wixford", role: "finance" },
    { email: "support.wixford@gmail.test", name: "Support Wixford", role: "support" },
];

export class SeedRefusedError extends Error {
    constructor(message: string) {
        super(message);
        this.name = "SeedRefusedError";
    }
}

export interface SeedOptions {
    readonly isProduction: boolean;
    readonly password: string | undefined;
    readonly staff: Pick<StaffRepository, "count" | "create">;
}

/** Checks that need no database, so callers can fail before connecting. */
export const assertSeedAllowed = (
    options: Pick<SeedOptions, "isProduction" | "password">,
): string => {
    if (options.isProduction) throw new SeedRefusedError("Refusing to seed staff in production.");
    if (!options.password) throw new SeedRefusedError("SEED_STAFF_PASSWORD is not set.");

    const issues = passwordPolicyIssues(options.password);
    if (issues.length > 0) {
        throw new SeedRefusedError(`SEED_STAFF_PASSWORD is too weak: ${issues.join(" ")}`);
    }
    return options.password;
};

export const seedStaff = async (options: SeedOptions): Promise<readonly string[]> => {
    const password = assertSeedAllowed(options);
    if ((await options.staff.count()) > 0) {
        throw new SeedRefusedError("Staff already exist; nothing was changed.");
    }

    const passwordHash = await hashPassword(password);
    for (const member of seed_staff) {
        await options.staff.create({
            ...member,
            status: "active",
            passwordHash,
            passwordChangedAt: new Date(),
        });
    }
    return seed_staff.map((member) => member.email);
};
