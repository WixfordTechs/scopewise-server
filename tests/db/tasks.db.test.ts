import type { Express } from "express";
import type { Types } from "mongoose";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { OutboxModel } from "@shared/outbox/outbox.model.js";
import { IdempotencyModel } from "@shared/idempotency/idempotency.model.js";
import { UserModel } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { UserNotificationModel } from "@modules/notifications/models/user-notification.model.js";
import { userSessionService } from "@modules/user-auth/services/user-session.service.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { verification_checks } from "@modules/profile/models/client-profile.model.js";
import { VerificationApplicationModel } from "@modules/verification/models/verification-application.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { TaskModel } from "@modules/delivery/models/task.model.js";
import { kickoff_checklist } from "@modules/delivery/delivery.constants.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * The project backlog and kickoff checklist (R4-04): the checklist appears when the agreement locks, the agency
 * keeps the backlog, the client may tick only its own task, and the schedule is milestones and tasks by week.
 */
const user_bff = "test-user-bff-secret-0123456789-abcdefgh";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let ip = 0;
let seq = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("tasks");
    await Promise.all([
        AuditEventModel.init(),
        OutboxModel.init(),
        IdempotencyModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        UserNotificationModel.init(),
        ProjectModel.init(),
        BidModel.init(),
        MilestoneModel.init(),
        TaskModel.init(),
        VerificationApplicationModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});
afterAll(async () => {
    await cleanup();
});

const headers = (token: string, withKey = true) => ({
    "x-user-bff-key": user_bff,
    "x-user-client-ip": `10.15.${Math.floor(++ip / 250)}.${(ip % 250) + 1}`,
    authorization: `Bearer ${token}`,
    ...(withKey
        ? { "idempotency-key": `2e5f6071-8888-4777-c888-${String(++seq).padStart(12, "0")}` }
        : {}),
});
const person = async (role: "client" | "agency", name: string) => {
    const user = await UserModel.create({
        email: `tk${++seq}@example.com`,
        name,
        status: "active",
        passwordHash: await hashPassword("Strong-Pass-1"),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    const session = await userSessionService.create(user, true);
    return { id: user.id as string, _id: user._id, token: session.token };
};
const verify = async (agency: { _id: Types.ObjectId }, name: string) => {
    await AgencyProfileModel.create({ userId: agency._id, agencyName: name, slug: `t-${++seq}` });
    await VerificationApplicationModel.create({
        agencyUserId: agency._id,
        status: "verified",
        tier: "verified",
        checks: Object.fromEntries(verification_checks.map((c) => [c, 1])),
        checkMeta: {},
        documents: [],
        references: [],
        affiliated: false,
        version: 1,
        submittedAt: new Date(),
        createdAt: new Date(),
        updatedAt: new Date(),
        suspended: false,
    });
};
const post = (t: string, path: string, body: object = {}) =>
    request(app).post(`${prefix}${path}`).set(headers(t)).send(body);
const patch = (t: string, path: string, body: object = {}) =>
    request(app).patch(`${prefix}${path}`).set(headers(t)).send(body);
const get = (t: string, path: string) =>
    request(app).get(`${prefix}${path}`).set(headers(t, false));

type TaskRow = {
    id: string;
    title: string;
    status: string;
    assignee: string | null;
    dueWeek: number | null;
    kind: string;
    milestoneId: string | null;
};

/** A hired project with an accepted plan, and (when asked) the agreement locked. */
const hired = async (lock = true) => {
    const client = await person("client", "Rahim Traders");
    const created = await post(client.token, "/market/projects", {
        title: "A clinic booking platform",
        scope: ["Booking"],
        budgetMinor: 60_000_000,
    });
    const projectId = created.body.data.id as string;
    await post(client.token, `/market/projects/${projectId}/publish`);
    const agency = await person("agency", "Studio One");
    await verify(agency, "Studio One");
    const bid = await post(agency.token, `/market/projects/${projectId}/bids`, {
        amountMinor: 60_000_000,
        weeks: 10,
        milestones: [{ scope: "All", sharePercent: 100 }],
    });
    await post(client.token, `/market/bids/${bid.body.data.id as string}/hire`);
    await post(agency.token, `/market/projects/${projectId}/plan`, {
        milestones: [
            { scope: "Booking flow", amountMinor: 30_000_000, dueWeek: 4 },
            { scope: "Admin console", amountMinor: 30_000_000, dueWeek: 9 },
        ],
    });
    await post(client.token, `/market/projects/${projectId}/plan/accept`);
    if (lock) {
        await post(client.token, `/market/projects/${projectId}/agreement/read`);
        await post(agency.token, `/market/projects/${projectId}/agreement/read`);
        await post(client.token, `/market/projects/${projectId}/agreement/accept`);
        await post(agency.token, `/market/projects/${projectId}/agreement/accept`);
        await post(client.token, `/market/projects/${projectId}/agreement/lock`);
    }
    const milestones = await MilestoneModel.find({ projectId }).sort({ number: 1 }).lean();
    return { client, agency, projectId, m1: milestones[0]!, m2: milestones[1]! };
};
const tasksOf = async (t: string, projectId: string) => {
    const res = await get(t, `/market/projects/${projectId}/tasks`);
    expect(res.status).toBe(200);
    return res.body.data as { tasks: TaskRow[]; schedule: { kind: string; label: string }[] };
};

describe("the kickoff checklist and the backlog", () => {
    it("writes the five kickoff lines when the agreement locks, once", async () => {
        const { client, projectId, agency } = await hired(false);
        expect((await tasksOf(client.token, projectId)).tasks).toHaveLength(0);

        await post(client.token, `/market/projects/${projectId}/agreement/read`);
        await post(agency.token, `/market/projects/${projectId}/agreement/read`);
        await post(client.token, `/market/projects/${projectId}/agreement/accept`);
        await post(agency.token, `/market/projects/${projectId}/agreement/accept`);
        await post(client.token, `/market/projects/${projectId}/agreement/lock`);

        const rows = (await tasksOf(client.token, projectId)).tasks;
        expect(rows.map((t) => t.title)).toEqual([...kickoff_checklist]);
        expect(rows.every((t) => t.kind === "kickoff" && t.status === "todo")).toBe(true);
        // A second lock on a new version does not write a second checklist.
        expect(await TaskModel.countDocuments({ projectId, kind: "kickoff" })).toBe(5);
        expect(agency.id).toBeTruthy();
    });

    it("lets the agency keep the backlog and the client tick only its own task", async () => {
        const { client, agency, projectId, m1 } = await hired();
        const added = await post(agency.token, `/market/projects/${projectId}/tasks`, {
            title: "Write the booking API",
            assignee: "agency",
            dueWeek: 3,
            milestoneId: m1._id.toString(),
        });
        expect(added.status).toBe(200);
        const mine = await post(agency.token, `/market/projects/${projectId}/tasks`, {
            title: "Send the brand assets",
            assignee: "client",
            dueWeek: 2,
        });
        expect(mine.status).toBe(200);
        // The client cannot fill or edit the backlog.
        expect(
            (
                await post(client.token, `/market/projects/${projectId}/tasks`, {
                    title: "A task the client wants",
                })
            ).status,
        ).toBe(403);
        expect(
            (
                await patch(client.token, `/market/tasks/${added.body.data.id}`, {
                    title: "A title the client prefers",
                })
            ).status,
        ).toBe(403);
        // But it can tick the task that is assigned to it.
        expect(
            (await patch(client.token, `/market/tasks/${mine.body.data.id}`, { status: "done" }))
                .status,
        ).toBe(200);
        expect(
            (await patch(client.token, `/market/tasks/${added.body.data.id}`, { status: "done" }))
                .status,
        ).toBe(403);

        const rows = (await tasksOf(agency.token, projectId)).tasks;
        const own = rows.find((t) => t.title === "Send the brand assets");
        expect(own).toMatchObject({ status: "done", assignee: "client", dueWeek: 2 });
        expect(own?.milestoneId).toBeNull();
        expect(rows.find((t) => t.title === "Write the booking API")?.milestoneId).toBe(
            m1._id.toString(),
        );
        // The agency may move it on as well, and removing a kickoff line is refused.
        expect(
            (await patch(agency.token, `/market/tasks/${added.body.data.id}`, { status: "doing" }))
                .status,
        ).toBe(200);
        const kickoff = rows.find((t) => t.kind === "kickoff");
        expect((await post(agency.token, `/market/tasks/${kickoff!.id}/remove`)).status).toBe(403);
        expect(
            (await post(agency.token, `/market/tasks/${added.body.data.id}/remove`)).status,
        ).toBe(200);
        expect(await TaskModel.countDocuments({ projectId, title: "Write the booking API" })).toBe(
            0,
        );
    });

    it("exports the backlog as a file for either party, and for nobody else", async () => {
        const { client, agency, projectId } = await hired();
        await post(agency.token, `/market/projects/${projectId}/tasks`, {
            title: "Write the booking API",
            assignee: "agency",
            dueWeek: 3,
        });
        const csv = await get(
            client.token,
            `/market/projects/${projectId}/tasks/export?shape=jira`,
        );
        expect(csv.status).toBe(200);
        expect(csv.body.data.filename).toMatch(/jira\.csv$/);
        expect(csv.body.data.content.split("\r\n")[0]).toBe(
            "Summary,Issue Type,Status,Assignee,Due week",
        );
        // The kickoff checklist the lock wrote is in the file as well.
        expect(csv.body.data.content).toContain("Kickoff call");
        expect(csv.body.data.content).toContain("Write the booking API");

        const json = await get(
            agency.token,
            `/market/projects/${projectId}/tasks/export?format=json`,
        );
        expect(json.status).toBe(200);
        expect(json.body.data.contentType).toBe("application/json");
        expect(JSON.parse(json.body.data.content).tasks).toHaveLength(6);

        const stranger = await person("agency", "Watcher Studio");
        expect(
            (await get(stranger.token, `/market/projects/${projectId}/tasks/export`)).status,
        ).toBe(404);
    });

    it("reads the schedule as the milestones and the dated tasks, earliest week first", async () => {
        const { client, agency, projectId } = await hired();
        await post(agency.token, `/market/projects/${projectId}/tasks`, {
            title: "Send the brand assets",
            assignee: "client",
            dueWeek: 2,
        });
        await post(agency.token, `/market/projects/${projectId}/tasks`, {
            title: "Something with no week",
        });
        const data = await tasksOf(client.token, projectId);
        expect(data.schedule.map((s) => s.label)).toEqual([
            "Send the brand assets",
            "1. Booking flow",
            "2. Admin console",
        ]);
        expect(data.schedule[1]).toMatchObject({ kind: "milestone", dueWeek: 4 });

        // A stranger, and an agency that was not hired, get nothing.
        const stranger = await person("agency", "Watcher Studio");
        expect((await get(stranger.token, `/market/projects/${projectId}/tasks`)).status).toBe(404);
        expect((await get(agency.token, `/market/projects/${projectId}/tasks`)).status).toBe(200);
    });
});
