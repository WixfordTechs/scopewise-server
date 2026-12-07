import { env } from "@config/env.js";

/**
 * Everything the Cloudinary adapter needs, already narrowed to strings.
 *
 * The env contract makes the three credentials all-or-nothing, but TypeScript
 * cannot see that from three independent optional fields. Reading them once
 * here turns the group into a single `CloudinaryConfig | null`, so callers get
 * either a complete configuration or a clean "not configured" branch — never a
 * half-filled object.
 */
export interface CloudinaryConfig {
    readonly cloudName: string;
    readonly apiKey: string;
    readonly apiSecret: string;
    readonly folder: string;
}

const readConfig = (): CloudinaryConfig | null => {
    const { CLOUDINARY_CLOUD_NAME, CLOUDINARY_API_KEY, CLOUDINARY_API_SECRET } = env;
    if (!CLOUDINARY_CLOUD_NAME || !CLOUDINARY_API_KEY || !CLOUDINARY_API_SECRET) return null;

    return Object.freeze({
        cloudName: CLOUDINARY_CLOUD_NAME,
        apiKey: CLOUDINARY_API_KEY,
        apiSecret: CLOUDINARY_API_SECRET,
        folder: env.CLOUDINARY_FOLDER,
    });
};

/** The complete settings, or `null` when this deployment has no credentials. */
export const cloudinaryConfig: CloudinaryConfig | null = readConfig();

/**
 * The root folder, regardless of whether uploads are enabled.
 *
 * URL parsing needs the ownership boundary even in environments that only read
 * stored documents, so this stays a plain `string`.
 */
export const mediaFolder: string = env.CLOUDINARY_FOLDER;

/** Expected cloud, or `undefined` when the deployment does not pin one. */
export const cloudinaryCloudName: string | undefined = env.CLOUDINARY_CLOUD_NAME;
