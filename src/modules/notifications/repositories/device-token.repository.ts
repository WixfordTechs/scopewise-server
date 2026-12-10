import type { Types } from "mongoose";
import { BaseRepository } from "@repositories/base.repository.js";
import {
    DeviceTokenModel,
    type DevicePlatform,
    type DeviceTokenDoc,
} from "@modules/notifications/models/device-token.model.js";

/** Values written when a device registers (or moves to another account). */
export interface DeviceRegistration {
    readonly ownerId: Types.ObjectId;
    readonly platform: DevicePlatform;
    readonly deviceName: string;
}

/** A single send never fans out to more devices than this in one query. */
const audience_limit = 1_000;

/**
 * Persistence for push registrations.
 *
 * The upsert is the important one: it is keyed by token alone, so signing in on
 * a device that already has a row transfers the row instead of duplicating it.
 */
export class DeviceTokenRepository extends BaseRepository<DeviceTokenDoc> {
    constructor() {
        super(DeviceTokenModel);
    }

    /** Active tokens for an audience, newest first. */
    public findActiveByOwners(ownerIds: readonly Types.ObjectId[]): Promise<DeviceTokenDoc[]> {
        if (ownerIds.length === 0) return Promise.resolve([]);
        return this.findMany(
            { ownerId: { $in: [...ownerIds] }, active: true },
            { limit: audience_limit, sort: "-lastSeenAt" },
        );
    }

    /** Active tokens for one account, for a "your devices" screen. */
    public findActiveByOwner(ownerId: Types.ObjectId): Promise<DeviceTokenDoc[]> {
        return this.findMany({ ownerId, active: true }, { limit: 100, sort: "-lastSeenAt" });
    }

    /** Registers a token, or moves an existing registration to this owner. */
    public async upsertByToken(
        token: string,
        registration: DeviceRegistration,
    ): Promise<DeviceTokenDoc> {
        const document = await DeviceTokenModel.findOneAndUpdate(
            { token },
            {
                $set: {
                    ownerId: registration.ownerId,
                    platform: registration.platform,
                    deviceName: registration.deviceName,
                    active: true,
                    lastSeenAt: new Date(),
                },
            },
            {
                returnDocument: "after",
                upsert: true,
                runValidators: true,
                setDefaultsOnInsert: true,
            },
        ).exec();

        if (!document) throw new Error("device token upsert returned no document");
        return document;
    }

    /** Retires tokens FCM rejected permanently. Returns rows changed. */
    public async deactivateByTokens(tokens: readonly string[]): Promise<number> {
        if (tokens.length === 0) return 0;
        const result = await this.updateMany(
            { token: { $in: [...tokens] } },
            { $set: { active: false } },
        );
        return result.modifiedCount;
    }
}

export const deviceTokenRepository = new DeviceTokenRepository();
