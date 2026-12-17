import type { Types } from "mongoose";

/**
 * Whether a project's estimate review allows it to be published (M10-T03: "confirmed scope, review status").
 *
 * The scope half is enforced in the publish command itself: a project that came from a brief needs a locked Scope
 * Pack. The review half cannot be enforced yet, because nothing creates a review request from a customer's brief
 * (that is plan item R7-03, routing medium and custom confidence to the review queue). Until then every project
 * passes. When R7-03 lands, this one function checks that the brief's review request is approved, and the publish
 * command does not change.
 */
export interface PublishDecision {
    readonly allowed: boolean;
    readonly reason?: string;
}

export interface PublishGate {
    check(project: { briefId: Types.ObjectId | null }): Promise<PublishDecision>;
}

export const publishGate: PublishGate = {
    check: () => Promise.resolve({ allowed: true }),
};
