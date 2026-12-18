import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { ReviewModel, type ReviewDoc } from "@modules/review/models/review.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Review Queue slice (M5-T03…T06) against a real MongoDB replica set.
 *
 * These cases are the acceptance evidence for the approved decisions: three statuses and terminal
 * outcomes (RQ-01/02), assignment authority (RQ-03 + X-RBAC-02a), open-only editing (RQ-04), the
 * hour caps (RQ-05 + RQ-19 — per item 200 h, per review 2000 h), version conflicts (RQ-08),
 * explicit approval preconditions (RQ-10), the required return note (RQ-07), cursor paging with the
 * `_id` tie-breaker (RQ-14 + N-DATA-02) and the four audit events (RQ-18, AUDIT-03 snapshot).
 */

const bff_secret = "test-bff-secret-0123456789-abcdefghijkl";
const password = "Admin@123456";
const prefix = "/api/v1/staff";

let app: Express;
let cleanup: () => Promise<void>;
let ipCounter = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("review-queue");
    await Promise.all([
        ReviewModel.init(),
        IdempotencyModel.init(),
        AuditEventModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": `10.9.${Math.floor(++ipCounter / 250)}.${(ipCounter % 250) + 1}`,
});

const seedStaff = async (email: string, role: StaffRole) =>
    staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });

const signIn = async (email: string): Promise<string> => {
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

let sequence = 0;

const seedReview = async (
    overrides: Partial<ReviewDoc> & { ownerId?: Types.ObjectId } = {},
): Promise<ReviewDoc> => {
    sequence += 1;
    const created = await ReviewModel.create({
        reference: `R-${3000 + sequence}`,
        status: "open",
        version: 1,
        type: "scope",
        confidence: 62,
        language: "en",
        brief: "A booking platform for local tours.",
        clientSnapshot: { name: `Client ${sequence}`, company: `Company ${sequence}` },
        projectSnapshot: { title: `Project ${sequence}` },
        items: [
            {
                itemId: "item-1",
                featureKey: "base",
                name: "Accounts and setup",
                status: "confirmed",
                hours: { o: 40, m: 60, p: 90 },
            },
        ],
        openQuestions: ["Who operates the payments?"],
        answeredQuestions: [],
        note: "",
        estimate: { buildHours: 60, lowMinor: 210_000, highMinor: 320_000, currency: "BDT" },
        createdBy: new Types.ObjectId(),
        ...overrides,
    });
    return created.toObject() as ReviewDoc;
};

const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });
const id = (doc: ReviewDoc) => doc._id.toString();

describe("review queue read surface (M5-T04)", () => {
    it("pages with a cursor and never repeats or skips a row", async () => {
        const admin = await seedStaff("rq.paging@example.com", "admin");
        const token = await signIn(admin.email);
        const created = [await seedReview(), await seedReview(), await seedReview()];

        const first = await request(app)
            .get(`${prefix}/reviews?limit=2`)
            .set(auth(token))
            .expect(200);

        expect(first.body.data.items).toHaveLength(2);
        expect(first.body.data.meta.hasNext).toBe(true);
        expect(first.body.data.items[0].id).toBe(id(created[0]!));
        expect(first.body.data.items[1].id).toBe(id(created[1]!));

        const second = await request(app)
            .get(
                `${prefix}/reviews?limit=2&cursor=${encodeURIComponent(first.body.data.meta.cursor)}`,
            )
            .set(auth(token))
            .expect(200);

        expect(second.body.data.items.map((row: { id: string }) => row.id)).toEqual([
            id(created[2]!),
        ]);
        expect(second.body.data.meta.hasNext).toBe(false);
        expect(second.body.data.meta.cursor).toBeNull();
    });

    it("scopes 'assigned to me' to the session owner and counts it honestly", async () => {
        const admin = await seedStaff("rq.mine.admin@example.com", "admin");
        const other = await seedStaff("rq.mine.other@example.com", "analyst");
        const token = await signIn(admin.email);
        const mine = await seedReview({ ownerId: new Types.ObjectId(admin._id) });
        await seedReview({ ownerId: new Types.ObjectId(other._id) });

        const list = await request(app)
            .get(`${prefix}/reviews?assignee=me&normalise=1`.replace("&normalise=1", ""))
            .set(auth(token))
            .expect(200);
        expect(list.body.data.items.map((row: { id: string }) => row.id)).toContain(id(mine));

        const summary = await request(app)
            .get(`${prefix}/reviews/summary`)
            .set(auth(token))
            .expect(200);
        expect(summary.body.data.counts.mine).toBeGreaterThanOrEqual(1);
    });

    it("returns the detail with the server-owned estimate in minor units", async () => {
        const admin = await seedStaff("rq.detail@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();

        const res = await request(app)
            .get(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .expect(200);

        expect(res.body.data.id).toBe(id(review));
        expect(res.body.data.version).toBe(1);
        expect(res.body.data.estimate).toEqual({
            buildHours: 60,
            lowMinor: 210_000,
            highMinor: 320_000,
            currency: "BDT",
        });
        expect(res.body.data.owner).toBeNull();
    });

    it("reports the Feature Library as unavailable instead of inventing keys (M9 pending)", async () => {
        const admin = await seedStaff("rq.options@example.com", "admin");
        const token = await signIn(admin.email);

        const res = await request(app)
            .get(`${prefix}/reviews/options`)
            .set(auth(token))
            .expect(200);

        expect(res.body.data.featuresAvailable).toBe(false);
        expect(res.body.data.features).toEqual([]);
        expect(Array.isArray(res.body.data.staff)).toBe(true);
    });
});

const createPayload = (overrides: Record<string, unknown> = {}) => ({
    type: "scope",
    confidence: 58,
    language: "en",
    brief: "A marketplace for second-hand farm equipment with bidding.",
    client: { name: "Nadia Rahman", company: "Agro Trading" },
    project: { title: "Farm equipment marketplace" },
    items: [
        {
            itemId: "item-1",
            featureKey: "base",
            name: "Accounts and setup",
            status: "confirmed",
            hours: { o: 40, m: 60, p: 90 },
        },
    ],
    openQuestions: ["Who handles delivery logistics?"],
    estimate: { buildHours: 60, lowMinor: 240_000, highMinor: 360_000, currency: "BDT" },
    ...overrides,
});

describe("staff-created draft (N-PLAN-02)", () => {
    it("creates one draft, generates the reference, audits it and replays the receipt", async () => {
        const admin = await seedStaff("rq.create@example.com", "admin");
        const token = await signIn(admin.email);

        const first = await request(app)
            .post(`${prefix}/reviews`)
            .set({ ...auth(token), "idempotency-key": "k-create-1" })
            .send(createPayload())
            .expect(201);

        expect(first.body.data.status).toBe("open");
        expect(first.body.data.version).toBe(1);

        const detail = await request(app)
            .get(`${prefix}/reviews/${first.body.data.id}`)
            .set(auth(token))
            .expect(200);
        expect(detail.body.data.reference).toMatch(/^R-\d{4}$/);
        expect(detail.body.data.client).toBe("Nadia Rahman");
        expect(detail.body.data.estimate.currency).toBe("BDT");

        const replay = await request(app)
            .post(`${prefix}/reviews`)
            .set({ ...auth(token), "idempotency-key": "k-create-1" })
            .send(createPayload())
            .expect(201);
        expect(replay.headers["idempotent-replayed"]).toBe("true");
        expect(replay.body.data.id).toBe(first.body.data.id);

        const event = await AuditEventModel.findOne({
            event: "review.created",
            targetId: first.body.data.id,
        }).exec();
        expect(event?.targetSnapshot).toMatchObject({ reference: detail.body.data.reference });

        const list = await request(app).get(`${prefix}/reviews`).set(auth(token)).expect(200);
        expect(list.body.data.items.map((row: { id: string }) => row.id)).toContain(
            first.body.data.id,
        );
    });

    it("requires an Idempotency-Key and refuses creating work for another analyst", async () => {
        const analyst = await seedStaff("rq.create.analyst@example.com", "analyst");
        const other = await seedStaff("rq.create.other@example.com", "analyst");
        const token = await signIn(analyst.email);

        const noKey = await request(app)
            .post(`${prefix}/reviews`)
            .set(auth(token))
            .send(createPayload())
            .expect(400);
        expect(noKey.body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");

        const foreign = await request(app)
            .post(`${prefix}/reviews`)
            .set({ ...auth(token), "idempotency-key": "k-create-foreign" })
            .send(createPayload({ ownerId: other._id.toString() }))
            .expect(403);
        expect(foreign.body.error.code).toBe("FORBIDDEN");
    });

    it("applies the approved hour caps at creation", async () => {
        const admin = await seedStaff("rq.create.caps@example.com", "admin");
        const token = await signIn(admin.email);

        const res = await request(app)
            .post(`${prefix}/reviews`)
            .set({ ...auth(token), "idempotency-key": "k-create-caps" })
            .send(
                createPayload({
                    items: [
                        {
                            itemId: "item-1",
                            featureKey: "base",
                            name: "Accounts",
                            status: "confirmed",
                            hours: { o: 10, m: 250, p: 260 },
                        },
                    ],
                }),
            )
            .expect(400);
        expect(res.body.error.code).toBe("VALIDATION_FAILED");
    });
});

describe("stale estimate flag (N-EST-01, option c)", () => {
    const itemsWith = (m: number) => [
        {
            itemId: "item-1",
            featureKey: "base",
            name: "Accounts and setup",
            status: "confirmed" as const,
            hours: { o: 40, m, p: 90 },
        },
    ];

    it("marks the estimate stale when hours change, and never clears it by editing back", async () => {
        const admin = await seedStaff("rq.stale@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();

        const before = await request(app)
            .get(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .expect(200);
        expect(before.body.data.estimateStale).toBe(false);

        await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 1, items: itemsWith(70) })
            .expect(200);

        const after = await request(app)
            .get(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .expect(200);
        expect(after.body.data.estimateStale).toBe(true);
        // RQ-06 still holds: the price is exactly what the estimation source supplied.
        expect(after.body.data.estimate).toEqual({
            buildHours: 60,
            lowMinor: 210_000,
            highMinor: 320_000,
            currency: "BDT",
        });

        await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 2, items: itemsWith(60) })
            .expect(200);

        const reverted = await request(app)
            .get(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .expect(200);
        expect(reverted.body.data.estimateStale).toBe(true);
    });

    it("does not mark a note or a rename as stale", async () => {
        const admin = await seedStaff("rq.notstale@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();

        await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({
                version: 1,
                note: "Client confirmed by phone.",
                items: [
                    {
                        itemId: "item-1",
                        featureKey: "base",
                        name: "Accounts, setup and billing",
                        status: "confirmed",
                        hours: { o: 40, m: 60, p: 90 },
                    },
                ],
            })
            .expect(200);

        const after = await request(app)
            .get(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .expect(200);
        expect(after.body.data.estimateStale).toBe(false);
    });

    it("approves a stale review and records the flag on the audit event", async () => {
        const admin = await seedStaff("rq.stale.approve@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();

        await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 1, items: itemsWith(70) })
            .expect(200);

        await request(app)
            .post(`${prefix}/reviews/${id(review)}/approve`)
            .set({ ...auth(token), "idempotency-key": "k-stale-approve" })
            .send({ version: 2 })
            .expect(200);

        const event = await AuditEventModel.findOne({
            event: "review.approved",
            targetId: id(review),
        }).exec();
        expect(event?.metadata).toMatchObject({ estimateStale: true });
    });
});

describe("save draft (M5-T05)", () => {
    it("rejects a stale version with VERSION_CONFLICT and the current version", async () => {
        const admin = await seedStaff("rq.version@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();

        await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 1, note: "first" })
            .expect(200);

        const stale = await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 1, note: "second" })
            .expect(409);

        expect(stale.body.error.code).toBe("VERSION_CONFLICT");
        expect(stale.body.error.message).toContain("2");
    });

    it("lets an analyst self-assign but refuses to move it to another analyst", async () => {
        const analyst = await seedStaff("rq.self@example.com", "analyst");
        const other = await seedStaff("rq.target@example.com", "analyst");
        const token = await signIn(analyst.email);
        const review = await seedReview();

        await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 1, ownerId: analyst._id.toString() })
            .expect(200);

        const stolen = await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 2, ownerId: other._id.toString() })
            .expect(403);
        expect(stolen.body.error.code).toBe("FORBIDDEN");
    });

    it("enforces the approved hour rules and caps", async () => {
        const admin = await seedStaff("rq.hours@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();
        const path = `${prefix}/reviews/${id(review)}`;

        const outOfOrder = await request(app)
            .patch(path)
            .set(auth(token))
            .send({
                version: 1,
                items: [
                    {
                        itemId: "a",
                        featureKey: null,
                        name: "X",
                        status: "review",
                        hours: { o: 90, m: 40, p: 120 },
                    },
                ],
            })
            .expect(400);
        expect(outOfOrder.body.error.code).toBe("VALIDATION_FAILED");

        const aboveCap = await request(app)
            .patch(path)
            .set(auth(token))
            .send({
                version: 1,
                items: [
                    {
                        itemId: "a",
                        featureKey: null,
                        name: "X",
                        status: "review",
                        hours: { o: 10, m: 250, p: 260 },
                    },
                ],
            })
            .expect(400);
        expect(aboveCap.body.error.code).toBe("VALIDATION_FAILED");
    });

    it("writes the scope and assignment audit events with a target snapshot", async () => {
        const admin = await seedStaff("rq.audit@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();

        await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 1, note: "checked", ownerId: admin._id.toString() })
            .expect(200);

        const scopeEvent = await AuditEventModel.findOne({
            event: "review.scope.updated",
            targetId: review._id,
        }).exec();
        expect(scopeEvent).not.toBeNull();
        expect(scopeEvent?.targetSnapshot).toMatchObject({ reference: review.reference });

        const assignEvent = await AuditEventModel.findOne({
            event: "review.assigned",
            targetId: review._id,
        }).exec();
        expect(assignEvent?.metadata).toMatchObject({
            fromOwnerId: "unassigned",
            toOwnerId: admin._id.toString(),
        });
    });
});

describe("decisions (M5-T06)", () => {
    it("requires the approve permission, which analysts do not hold", async () => {
        const analyst = await seedStaff("rq.decide.analyst@example.com", "analyst");
        const token = await signIn(analyst.email);
        const review = await seedReview();

        const res = await request(app)
            .post(`${prefix}/reviews/${id(review)}/approve`)
            .set({ ...auth(token), "idempotency-key": "k-analyst-1" })
            .send({ version: 1 })
            .expect(403);
        expect(res.body.error.code).toBe("FORBIDDEN");
    });

    it("requires an Idempotency-Key, then approves once and replays the receipt", async () => {
        const admin = await seedStaff("rq.decide.admin@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview();

        const missing = await request(app)
            .post(`${prefix}/reviews/${id(review)}/approve`)
            .set(auth(token))
            .send({ version: 1 })
            .expect(400);
        expect(missing.body.error.code).toBe("IDEMPOTENCY_KEY_REQUIRED");

        const first = await request(app)
            .post(`${prefix}/reviews/${id(review)}/approve`)
            .set({ ...auth(token), "idempotency-key": "k-approve-1" })
            .send({ version: 1 })
            .expect(200);
        expect(first.body.data.status).toBe("approved");
        expect(first.body.data.version).toBe(2);

        const replay = await request(app)
            .post(`${prefix}/reviews/${id(review)}/approve`)
            .set({ ...auth(token), "idempotency-key": "k-approve-1" })
            .send({ version: 1 })
            .expect(200);
        expect(replay.headers["idempotent-replayed"]).toBe("true");
        expect(replay.body.data).toEqual(first.body.data);

        const event = await AuditEventModel.findOne({
            event: "review.approved",
            targetId: review._id,
        }).exec();
        expect(event?.metadata).toMatchObject({ fromStatus: "open", toStatus: "approved" });

        // A second decision on a terminal review is a precondition failure, not a new approval.
        const again = await request(app)
            .post(`${prefix}/reviews/${id(review)}/approve`)
            .set({ ...auth(token), "idempotency-key": "k-approve-2" })
            .send({ version: 2 })
            .expect(412);
        expect(again.body.error.code).toBe("PRECONDITION_FAILED");
    });

    it("requires a note to return, and blocks approval of an unresolved custom feature", async () => {
        const admin = await seedStaff("rq.decide.return@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview({
            items: [
                {
                    itemId: "custom-1",
                    featureKey: null,
                    name: "Custom import",
                    status: "review",
                    hours: { o: 0, m: 0, p: 10 },
                },
            ],
        });

        const blocked = await request(app)
            .post(`${prefix}/reviews/${id(review)}/approve`)
            .set({ ...auth(token), "idempotency-key": "k-custom-1" })
            .send({ version: 1 })
            .expect(412);
        expect(blocked.body.error.code).toBe("PRECONDITION_FAILED");

        const noNote = await request(app)
            .post(`${prefix}/reviews/${id(review)}/return`)
            .set({ ...auth(token), "idempotency-key": "k-return-1" })
            .send({ version: 1 })
            .expect(400);
        expect(noNote.body.error.code).toBe("VALIDATION_FAILED");

        const returned = await request(app)
            .post(`${prefix}/reviews/${id(review)}/return`)
            .set({ ...auth(token), "idempotency-key": "k-return-2" })
            .send({ version: 1, note: "Which import format is expected?" })
            .expect(200);
        expect(returned.body.data.status).toBe("returned");
    });

    it("refuses to edit a decided review", async () => {
        const admin = await seedStaff("rq.decide.edit@example.com", "admin");
        const token = await signIn(admin.email);
        const review = await seedReview({ status: "returned", closedAt: new Date() });

        const res = await request(app)
            .patch(`${prefix}/reviews/${id(review)}`)
            .set(auth(token))
            .send({ version: 1, note: "late edit" })
            .expect(412);
        expect(res.body.error.code).toBe("PRECONDITION_FAILED");
    });
});
