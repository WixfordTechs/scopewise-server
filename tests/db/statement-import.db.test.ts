import type { Express } from "express";
import { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { StaffLoginAttemptModel } from "@modules/staff-auth/models/staff-login-attempt.model.js";
import { StaffModel } from "@modules/staff-auth/models/staff.model.js";
import { StaffSessionModel } from "@modules/staff-auth/models/staff-session.model.js";
import { StaffTokenModel } from "@modules/staff-auth/models/staff-token.model.js";
import { staffRepository } from "@modules/staff-auth/repositories/staff.repository.js";
import type { StaffRole } from "@modules/staff-auth/constants/staff-auth.constants.js";
import { PaymentIntentModel } from "@modules/money/models/payment-intent.model.js";
import {
    StatementImportModel,
    StatementRowModel,
} from "@modules/money/models/statement-import.model.js";
import { parseCsv, statement_columns } from "@modules/money/services/statement-import.service.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

const prefix = "/api/v1/staff";
const bff_secret = process.env.STAFF_BFF_SECRET ?? "";
const password = "«FREEPI_SECRET:SECRET_1397»";
const header = statement_columns.join(",");

let app: Express;
let cleanup: () => Promise<void>;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("statements");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        StaffModel.init(),
        StaffSessionModel.init(),
        StaffTokenModel.init(),
        StaffLoginAttemptModel.init(),
        PaymentIntentModel.init(),
        StatementImportModel.init(),
        StatementRowModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({
    "x-staff-bff-key": bff_secret,
    "x-staff-client-ip": "10.12.12.12",
});
const key = (): string => `c4d5e6f7-7777-4888-8999-${String(++seq).padStart(12, "0")}`;
const as = (bearer: string, withKey = false) => ({
    ...bff(),
    authorization: `Bearer ${bearer}`,
    ...(withKey ? { "idempotency-key": key() } : {}),
});

const staffToken = async (role: StaffRole): Promise<string> => {
    const email = `si${++seq}@example.test`;
    await staffRepository.create({
        email,
        role,
        status: "active",
        passwordHash: await hashPassword(password),
    });
    const res = await request(app)
        .post(`${prefix}/auth/login`)
        .set(bff())
        .send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const post = (bearer: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(as(bearer, true)).send(body);
const get = (bearer: string, path: string) => request(app).get(`${prefix}${path}`).set(as(bearer));

/** A verified sandbox payment intent that a statement row can match against. */
const intent = async (amountMinor: number, currency: "BDT" = "BDT") => {
    const orderId = `SWINTENT${++seq}`;
    const doc = await PaymentIntentModel.create({
        kind: "milestone_funding_sandbox",
        subjectKey: `milestone:${new Types.ObjectId().toString()}`,
        provider: "shurjopay",
        environment: "sandbox",
        orderId,
        providerOrderId: `PP${++seq}`,
        milestoneId: new Types.ObjectId(),
        projectId: new Types.ObjectId(),
        clientId: new Types.ObjectId(),
        agencyId: new Types.ObjectId(),
        amountMinor,
        currency,
        status: "verified",
        verifiedAt: new Date(),
    });
    return { orderId, providerOrderId: doc.providerOrderId as string, id: doc._id.toString() };
};

const csv = (...rows: string[]): string => [header, ...rows].join("\n");

describe("provider statement import (F-11)", () => {
    it("matches, flags and stores every row of a valid synthetic statement", async () => {
        const matched = await intent(250_000);
        const mismatched = await intent(500_000);
        const admin = await staffToken("admin");
        const body = csv(
            `REF-1,${matched.orderId},250000,BDT,settled,2026-12-29T10:00:00Z`,
            `REF-2,${mismatched.orderId},499900,BDT,settled,2026-12-29T10:05:00Z`,
            "REF-3,SW-NOT-OURS,120000,BDT,settled,2026-12-29T10:10:00Z",
            "REF-4,,not-a-number,BDT,settled,2026-12-29T10:15:00Z",
        );
        const res = await post(admin, "/statements/import", {
            fileName: "sandbox-statement-2026-12-29.csv",
            provider: "shurjopay",
            csv: body,
            synthetic: true,
        });
        expect(res.status).toBe(200);
        expect(res.body.data.import).toMatchObject({
            totalRows: 4,
            synthetic: true,
            simulation: "DEMO_SIMULATED",
            rejected: false,
            matchedMinor: 250_000,
            unmatchedMinor: 120_000,
            mismatchMinor: 499_900,
        });
        expect(res.body.data.import.rowCounts).toMatchObject({
            matched: 1,
            mismatch: 1,
            unmatched: 1,
            invalid: 1,
        });
        const states = res.body.data.rows.map((row: { state: string }) => row.state);
        expect(states).toEqual(["matched", "mismatch", "unmatched", "invalid"]);
        expect(res.body.data.rows[1].reason).toBe("amount_mismatch");
        expect(res.body.data.rows[2].reason).toBe("no_internal_payment");
        expect(res.body.data.rows[3].reason).toBe("amount_invalid");
    });

    it("rejects a file whose header is not the provider-neutral contract", async () => {
        const admin = await staffToken("admin");
        const res = await post(admin, "/statements/import", {
            fileName: "wrong-format.csv",
            provider: "shurjopay",
            csv: "reference,amount\nA,100",
        });
        expect(res.status).toBe(200);
        expect(res.body.data.import.rejected).toBe(true);
        expect(String(res.body.data.import.rejectionReason)).toContain("header_invalid");
        expect(res.body.data.rows).toEqual([]);
        expect(
            await AuditEventModel.countDocuments({ event: "money.statement_import_rejected" }),
        ).toBeGreaterThan(0);
    });

    it("detects duplicates inside one file and across a re-import, without matching twice", async () => {
        const admin = await staffToken("admin");
        const matched = await intent(90_000);
        const row = `REF-9,${matched.orderId},90000,BDT,settled,2026-12-29T11:00:00Z`;
        const first = await post(admin, "/statements/import", {
            fileName: "dupes.csv",
            provider: "shurjopay",
            csv: csv(row, row),
        });
        expect(first.status).toBe(200);
        expect(first.body.data.rows.map((r: { state: string }) => r.state)).toEqual([
            "matched",
            "duplicate",
        ]);
        const again = await post(admin, "/statements/import", {
            fileName: "dupes.csv",
            provider: "shurjopay",
            csv: csv(row),
        });
        expect(again.status).toBe(200);
        expect(again.body.data.rows[0].state).toBe("duplicate");
        expect(again.body.data.import.matchedMinor).toBe(0);
        // Only one matched row ever exists for that provider reference.
        expect(
            await StatementRowModel.countDocuments({ state: "matched", providerRef: "REF-9" }),
        ).toBe(1);
    });

    it("flags a provider status that contradicts a verified internal payment", async () => {
        const admin = await staffToken("admin");
        const matched = await intent(120_000);
        const res = await post(admin, "/statements/import", {
            fileName: "conflict.csv",
            provider: "shurjopay",
            csv: csv(`REF-C,${matched.orderId},120000,BDT,failed,2026-12-29T12:00:00Z`),
        });
        expect(res.body.data.rows[0].state).toBe("mismatch");
        expect(res.body.data.rows[0].reason).toBe("provider_status_conflict");
    });

    it("lets Finance review a flagged row once and keeps the state as evidence", async () => {
        const finance = await staffToken("finance");
        const admin = await staffToken("admin");
        const res = await post(admin, "/statements/import", {
            fileName: "review.csv",
            provider: "shurjopay",
            csv: csv("REF-R,SW-UNKNOWN,50_000,BDT,settled,2026-12-29T13:00:00Z"),
        });
        const importId = res.body.data.import.id as string;
        const rowId = res.body.data.rows[0].id as string;

        expect(
            (await post(finance, `/statements/${importId}/rows/${rowId}/review`, { note: "x" }))
                .status,
        ).toBe(403);
        const reviewed = await post(admin, `/statements/${importId}/rows/${rowId}/review`, {
            note: "Paid to a different merchant account; raised with the partner.",
        });
        expect(reviewed.status).toBe(200);
        expect(reviewed.body.data.review).toMatchObject({
            note: "Paid to a different merchant account; raised with the partner.",
        });
        // The state is not rewritten by a review.
        expect(reviewed.body.data.state).toBe("invalid");
        expect(
            (await post(admin, `/statements/${importId}/rows/${rowId}/review`, { note: "again" }))
                .status,
        ).toBe(409);

        const detail = await get(finance, `/statements/${importId}?state=invalid`);
        expect(detail.status).toBe(200);
        expect(detail.body.data.rows.length).toBe(1);
        const list = await get(finance, "/statements");
        expect(list.status).toBe(200);
        expect(list.body.data.imports.length).toBeGreaterThan(0);
        expect(list.body.data.rowStates).toContain("mismatch");
    });

    it("parses quoted CSV cells and keeps the contract columns in order", () => {
        const rows = parseCsv('a,b\n"one ""quoted"" cell",two\n');
        expect(rows).toEqual([
            ["a", "b"],
            ['one "quoted" cell', "two"],
        ]);
        expect(statement_columns[0]).toBe("provider_ref");
        expect(statement_columns).toHaveLength(6);
    });
});
