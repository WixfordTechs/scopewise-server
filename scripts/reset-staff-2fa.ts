#!/usr/bin/env tsx
/**
 * Turns two-factor off for one staff account so they can enrol again.
 *
 *   pnpm reset:staff-2fa someone@example.com
 *
 * For the case no other admin is left to use the console. Ends their sessions.
 */
const main = async (): Promise<number> => {
    const email = process.argv[2]?.trim().toLowerCase();
    if (!email) {
        console.error("Usage: pnpm reset:staff-2fa <email>");
        return 1;
    }

    const { connectDb, disconnectDb } = await import("@config/db.js");
    const { staffRepository } =
        await import("@modules/staff-auth/repositories/staff.repository.js");
    const { staffSessionService } =
        await import("@modules/staff-auth/services/staff-session.service.js");
    const { auditService } = await import("@shared/audit/audit.service.js");
    const { withTransaction } = await import("@shared/database/transaction.js");
    const { StaffTwoFactorChallengeModel } =
        await import("@modules/staff-auth/models/staff-two-factor-challenge.model.js");

    try {
        await connectDb();
        const staff = await staffRepository.findByEmail(email);
        if (!staff) {
            console.error(`No staff account for ${email}`);
            return 1;
        }
        const revoked = await withTransaction(async (session) => {
            await staffRepository.updateById(
                staff._id,
                {
                    $set: { twoFactorEnabled: false, twoFactorSecret: null },
                    $unset: { twoFactorLastStep: "", twoFactorRecoveryHashes: "" },
                },
                { session },
            );
            await StaffTwoFactorChallengeModel.deleteMany({ staffId: staff._id }, { session });
            const count = await staffSessionService.revokeAllForStaff(
                staff._id,
                "two_factor_reset",
                { session },
            );
            await auditService.record(
                {
                    event: "staff.two_factor_reset",
                    targetType: "staff",
                    targetId: staff._id,
                    metadata: { revokedSessions: count },
                },
                { session },
            );
            return count;
        });
        console.log(`Two-factor reset for ${email}; ended ${revoked} session(s).`);
        return 0;
    } catch (err) {
        console.error(err);
        return 1;
    } finally {
        await disconnectDb().catch(() => undefined);
    }
};

process.exit(await main());
