#!/usr/bin/env tsx
/**
 * Creates the two accounts the full-stack browser harness (`scopewise-web` `pnpm e2e:fullstack`) signs in with:
 * one active client and one active, verified agency. Both have a known password so the harness can sign in through
 * the real form without reading a verification code.
 *
 *   E2E_CLIENT_EMAIL=... E2E_AGENCY_EMAIL=... E2E_PASSWORD=... pnpm seed:e2e
 *
 * Development and test only: refuses production, and never overwrites an existing user with the same email.
 * Meant for a throwaway database (the harness starts its own replica set); do not run it against a shared one.
 */
const main = async (): Promise<number> => {
    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { env } = await import("@config/env.js");
    const { UserModel } = await import("@modules/user-auth/models/user.model.js");
    const { UserRoleModel } = await import("@modules/user-auth/models/user-role.model.js");
    const { AgencyProfileModel } = await import("@modules/profile/models/agency-profile.model.js");
    const { verification_checks } = await import("@modules/profile/models/client-profile.model.js");
    const { VerificationApplicationModel } =
        await import("@modules/verification/models/verification-application.model.js");
    const { hashPassword } = await import("@shared/security/password.service.js");

    if (env.isProduction) {
        console.error("Refusing to seed e2e accounts in production.");
        return 1;
    }
    const clientEmail = process.env.E2E_CLIENT_EMAIL?.trim().toLowerCase();
    const agencyEmail = process.env.E2E_AGENCY_EMAIL?.trim().toLowerCase();
    const outsiderEmail = process.env.E2E_OUTSIDER_EMAIL?.trim().toLowerCase();
    const scenarioCount = Number(process.env.E2E_SCENARIO_ACCOUNTS ?? "0");
    const password = process.env.E2E_PASSWORD;
    if (!clientEmail || !agencyEmail || !password) {
        console.error("E2E_CLIENT_EMAIL, E2E_AGENCY_EMAIL and E2E_PASSWORD are required.");
        return 1;
    }
    if (!Number.isInteger(scenarioCount) || scenarioCount < 0 || scenarioCount > 20) {
        console.error("E2E_SCENARIO_ACCOUNTS must be an integer between 0 and 20.");
        return 1;
    }
    const scenarioEmails = Array.from({ length: scenarioCount }, (_, index) => {
        const n = index + 1;
        return [`client${n}@e2e.scopewise.test`, `agency${n}@e2e.scopewise.test`];
    }).flat();

    try {
        await connectDb();
        const emails = [
            clientEmail,
            agencyEmail,
            ...(outsiderEmail ? [outsiderEmail] : []),
            ...scenarioEmails,
        ];
        const existing = await UserModel.findOne({
            email: { $in: emails },
        })
            .select({ _id: 1 })
            .lean()
            .exec();
        if (existing) {
            console.error("An e2e account already exists; nothing was changed.");
            return 1;
        }

        const now = new Date();
        const passwordHash = await hashPassword(password);
        const person = async (email: string, name: string, role: "client" | "agency") => {
            const user = await UserModel.create({
                email,
                name,
                status: "active",
                passwordHash,
                emailVerifiedAt: now,
                termsVersion: "e2e-1",
                termsAcceptedAt: now,
            });
            await UserRoleModel.create({ userId: user._id, role });
            return user;
        };

        const verifiedAgency = async (
            email: string,
            name: string,
            agencyName: string,
            slug: string,
        ) => {
            const agency = await person(email, name, "agency");
            await AgencyProfileModel.create({
                userId: agency._id,
                agencyName,
                slug,
                tier: "verified",
                verification: {
                    status: "verified",
                    tier: "verified",
                    checks: {},
                    submittedAt: now,
                },
            });
            await VerificationApplicationModel.create({
                agencyUserId: agency._id,
                status: "verified",
                tier: "verified",
                checks: Object.fromEntries(verification_checks.map((c) => [c, 1])),
                checkMeta: {},
                documents: [],
                references: [],
                affiliated: false,
                version: 1,
                submittedAt: now,
                decidedAt: now,
                suspended: false,
            });
            return agency;
        };

        await person(clientEmail, "E2E Client", "client");
        if (outsiderEmail) await person(outsiderEmail, "E2E Outsider", "client");
        await verifiedAgency(agencyEmail, "E2E Agency", "E2E Studio", "e2e-studio");
        for (let n = 1; n <= scenarioCount; n += 1) {
            await person(`client${n}@e2e.scopewise.test`, `E2E Client ${n}`, "client");
            await verifiedAgency(
                `agency${n}@e2e.scopewise.test`,
                `E2E Agency ${n}`,
                `E2E Studio ${n}`,
                `e2e-studio-${n}`,
            );
        }

        console.log(
            `Seeded e2e accounts: ${clientEmail} (client), ${agencyEmail} (verified agency)${
                outsiderEmail ? `, ${outsiderEmail} (outsider client)` : ""
            }${scenarioCount > 0 ? `, ${scenarioCount} isolated scenario client/agency pairs` : ""}.`,
        );
        return 0;
    } catch (err) {
        console.error(err);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
