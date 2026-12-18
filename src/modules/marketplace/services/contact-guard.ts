import type { Types } from "mongoose";
import { Types as MongooseTypes } from "mongoose";
import { ValidationError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import { withTransaction } from "@shared/database/transaction.js";
import { ContactAttemptModel } from "@modules/marketplace/models/contact-attempt.model.js";
import { FlagModel } from "@modules/marketplace/models/flag.model.js";
import { staffNotificationProducer } from "@modules/notifications/staff-notification.producer.js";

/** D8: the third refused attempt raises a moderation flag, and every third one after it. */
export const contact_attempts_per_flag = 3;
/** From this many refused attempts the flag is red instead of amber. */
const red_from = 6;

export interface ContactWhere {
    /** A display word for staff ("Bid", "Message", "Profile"); never the refused text. */
    readonly location: string;
    readonly projectId?: string | Types.ObjectId | undefined;
    readonly bidId?: string | Types.ObjectId | undefined;
}

const toId = (value: string | Types.ObjectId | undefined): Types.ObjectId | null =>
    value === undefined
        ? null
        : typeof value === "string"
          ? MongooseTypes.ObjectId.isValid(value)
              ? new MongooseTypes.ObjectId(value)
              : null
          : value;

/**
 * Counts one refused attempt and, on every third, raises a flag for staff. It runs outside any request
 * transaction on purpose: the request that was refused rolls back, the count must not. A failure here is logged
 * and swallowed, because the person must still get the refusal they earned.
 */
export const recordContactAttempt = async (
    agencyId: string,
    where: ContactWhere,
): Promise<void> => {
    if (!MongooseTypes.ObjectId.isValid(agencyId)) return;
    const id = new MongooseTypes.ObjectId(agencyId);
    try {
        const row = await ContactAttemptModel.findOneAndUpdate(
            { agencyId: id },
            { $inc: { count: 1 }, $set: { lastAt: new Date() } },
            { upsert: true, returnDocument: "after" },
        ).exec();
        if (row.count % contact_attempts_per_flag !== 0) return;
        const severity = row.count >= red_from ? "red" : "amber";
        // M4-T04/R7-10: the flag and the staff bell row commit together, so staff never see a notice for a flag
        // that rolled back, nor a flag nobody was told about.
        await withTransaction(async (session) => {
            const [flag] = await FlagModel.create(
                [
                    {
                        kind: "contact",
                        severity,
                        agencyId: id,
                        projectId: toId(where.projectId),
                        bidId: toId(where.bidId),
                        location: where.location,
                        text: `Tried to share contact details ${row.count} times (latest in: ${where.location.toLowerCase()}).`,
                    },
                ],
                { session },
            );
            await staffNotificationProducer.flagRaised(
                { flagId: flag!._id.toString(), severity, location: where.location },
                session,
            );
        });
    } catch (error) {
        logger.error({ err: error }, "could not record a contact attempt");
    }
};

/**
 * Runs a contact check for an agency. When it refuses, the attempt is counted (and flagged on the third) and the
 * same refusal is rethrown unchanged.
 */
export const flagOnRefusal = async (
    agencyId: string,
    where: ContactWhere,
    check: () => void,
): Promise<void> => {
    try {
        check();
    } catch (error) {
        if (error instanceof ValidationError) await recordContactAttempt(agencyId, where);
        throw error;
    }
};
