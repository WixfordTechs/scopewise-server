/**
 * Human-readable review reference (`R-2041`).
 *
 * Server-generated only: the client never supplies it. Uniqueness is enforced by the index and a
 * bounded retry in the repository, so a collision costs a new number, not a failed request.
 */
export const nextReviewReference = (): string => {
    const digits = Math.floor(Math.random() * 9000) + 1000; // R-1000 … R-9999
    return `R-${digits}`;
};
