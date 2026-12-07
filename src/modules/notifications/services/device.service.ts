import { Types } from "mongoose";
import { BadRequestError, InvalidIdError } from "@shared/errors/app.error.js";
import { logger } from "@utils/logger.js";
import {
    device_platforms,
    type DevicePlatform,
    type DeviceTokenDoc,
} from "@modules/notifications/models/device-token.model.js";
import { deviceTokenRepository } from "@modules/notifications/repositories/device-token.repository.js";

/** FCM tokens are far longer than this; the floor only filters obvious junk. */
const token_min_length = 20;
const token_max_length = 4_096;
const device_name_max_length = 120;

export interface RegisterDeviceInput {
    readonly token: string;
    readonly platform?: DevicePlatform;
    readonly deviceName?: string;
}

/**
 * Push registrations for a signed-in account.
 *
 * Registering the same token again is an update, not a duplicate: a device
 * belongs to whoever signed in last, and the unique token index makes that
 * transfer atomic.
 */
export class DeviceService {
    /** Registers (or re-owns) this installation's FCM token. */
    public static async register(
        ownerId: string,
        input: RegisterDeviceInput,
    ): Promise<DeviceTokenDoc> {
        const owner = DeviceService.ownerObjectId(ownerId);
        const token = input.token.trim();

        if (token.length < token_min_length || token.length > token_max_length) {
            throw new BadRequestError("That push token looks incomplete", {
                errors: [{ field: "token", message: "Check the push token and try again" }],
            });
        }

        const platform = input.platform ?? "web";
        if (!device_platforms.includes(platform)) {
            throw new BadRequestError("Unsupported device platform", {
                errors: [{ field: "platform", message: "Use web, android or ios" }],
            });
        }

        const device = await deviceTokenRepository.upsertByToken(token, {
            ownerId: owner,
            platform,
            deviceName: (input.deviceName ?? "").trim().slice(0, device_name_max_length),
        });

        logger.info(
            { deviceId: String(device._id), platform: device.platform },
            "device registered for push",
        );
        return device;
    }

    /** The caller's active devices, newest first. */
    public static list(ownerId: string): Promise<DeviceTokenDoc[]> {
        return deviceTokenRepository.findActiveByOwner(DeviceService.ownerObjectId(ownerId));
    }

    /** Removes one registration, but only if it belongs to the caller. */
    public static async remove(ownerId: string, deviceId: string): Promise<boolean> {
        const owner = DeviceService.ownerObjectId(ownerId);
        if (!Types.ObjectId.isValid(deviceId)) throw new InvalidIdError("Invalid device id");

        const device = await deviceTokenRepository.findOne({
            _id: new Types.ObjectId(deviceId),
            ownerId: owner,
        });
        if (!device) return false;

        await deviceTokenRepository.deleteById(device._id);
        return true;
    }

    /** Stops notifications everywhere for this account. */
    public static removeAll(ownerId: string): Promise<number> {
        return deviceTokenRepository.deleteMany({
            ownerId: DeviceService.ownerObjectId(ownerId),
        });
    }

    private static ownerObjectId(ownerId: string): Types.ObjectId {
        if (!Types.ObjectId.isValid(ownerId)) throw new InvalidIdError("Invalid user id");
        return new Types.ObjectId(ownerId);
    }
}
