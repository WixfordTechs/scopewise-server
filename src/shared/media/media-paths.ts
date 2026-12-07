import { cloudinaryCloudName, mediaFolder } from "@config/cloudinary.js";

/** The only host whose files this service owns. */
const cloud_host = "res.cloudinary.com";

/** Path segments that identify a transformation, e.g. `c_fill`, `w_400`, `q_auto`. */
const transformation_segment = /^[a-z]{1,3}_[^/]+$/i;

/**
 * True when `publicId` sits inside this deployment's folder.
 *
 * This is the ownership boundary for destructive calls: a public id from
 * another project, a traversal attempt or an empty value is rejected before it
 * ever reaches the Cloudinary API.
 */
export const isOwnedPublicId = (publicId: string): boolean => {
    const id = publicId.trim();
    if (!id || id.includes("..") || id.startsWith("/")) return false;
    return id.startsWith(`${mediaFolder}/`);
};

/**
 * The Cloudinary id behind a stored URL.
 *
 * Delivery URLs look like
 * `https://res.cloudinary.com/<cloud>/image/upload/c_fill,w_400/v1712/folder/name.jpg`.
 * Transformations, the version segment and — for images and videos — the file
 * extension are implementation detail, not part of the id. Raw files are the
 * exception: Cloudinary keeps their extension in the public id.
 *
 * Returns `null` for anything that is not one of our own uploads, so callers
 * may pass arbitrary strings from stored documents.
 */
export const publicIdFromUrl = (value: string): string | null => {
    let url: URL;
    try {
        url = new URL(value);
    } catch {
        return null;
    }

    if (url.hostname !== cloud_host) return null;
    if (cloudinaryCloudName && !url.pathname.startsWith(`/${cloudinaryCloudName}/`)) {
        return null;
    }

    const segments = url.pathname.split("/").filter(Boolean);
    const uploadAt = segments.indexOf("upload");
    if (uploadAt < 1) return null;

    const resourceType = segments[uploadAt - 1] ?? "";
    if (!["image", "video", "raw"].includes(resourceType)) return null;

    let rest = segments.slice(uploadAt + 1);

    // Drop the version marker and everything before it (transformations).
    const versionAt = rest.findIndex((segment) => /^v\d+$/.test(segment));
    if (versionAt >= 0) {
        rest = rest.slice(versionAt + 1);
    } else {
        while (rest.length > 0 && transformation_segment.test(rest[0] ?? "")) rest.shift();
    }

    let publicId = rest.join("/");
    if (resourceType !== "raw") publicId = publicId.replace(/\.[a-z0-9]+$/i, "");

    publicId = decodeURIComponent(publicId);
    return publicId && isOwnedPublicId(publicId) ? publicId : null;
};

/** Every string inside `value`, recursively — documents nest uploads deeply. */
const allStrings = (value: unknown, found: string[] = []): string[] => {
    if (typeof value === "string") {
        found.push(value);
    } else if (Array.isArray(value)) {
        for (const entry of value) allStrings(entry, found);
    } else if (value && typeof value === "object") {
        for (const entry of Object.values(value)) allStrings(entry, found);
    }

    return found;
};

/** Every owned upload URL a record holds, so a rewrite can be diffed. */
export const uploadedUrls = (items: readonly unknown[]): Set<string> => {
    const urls = new Set<string>();
    for (const raw of allStrings(items)) {
        if (publicIdFromUrl(raw)) urls.add(raw);
    }
    return urls;
};
