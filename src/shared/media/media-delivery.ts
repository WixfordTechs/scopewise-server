/**
 * How Cloudinary serves a stored asset (X-FILE-02).
 *
 * `upload` is the plain public type — an open CDN address anyone holding it can read. `private` and `authenticated`
 * only answer a signed request, and a signed link with `expires_at` stops working when that moment passes.
 */
export const media_delivery_types = ["upload", "private", "authenticated"] as const;
export type MediaDeliveryType = (typeof media_delivery_types)[number];
