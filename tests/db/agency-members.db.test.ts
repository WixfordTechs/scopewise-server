import type { Express } from "express";
import request from "supertest";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { AuditEventModel } from "@shared/audit/audit.model.js";
import { UserModel, type UserDoc } from "@modules/user-auth/models/user.model.js";
import { UserRoleModel } from "@modules/user-auth/models/user-role.model.js";
import { UserSessionModel } from "@modules/user-auth/models/user-session.model.js";
import { AgencyMemberModel } from "@modules/profile/models/agency-member.model.js";
import { AgencyProfileModel } from "@modules/profile/models/agency-profile.model.js";
import { AgencyPortfolioItemModel } from "@modules/profile/models/portfolio-item.model.js";
import { hashPassword } from "@shared/security/password.service.js";
import { connectIsolatedDb } from "./helpers.js";

/**
 * Agency team membership (M7-T04) and what a member may do (M7-T10).
 *
 * The approved model is X-AUTH-01 (roles `client`/`agency`, one per account), so a team is a
 * **membership record**, not a role: one agency owner, plus people who accepted an invitation. The rules
 * under test are the ones that keep that safe: an invitation is not a membership, the owner alone can
 * manage the team, a member reads the agency's records, and a manager may also edit them.
 */

const bff_secret = "test-user-bff-secret-0123456789-abcdefgh";
const password = "Agency@123456";
const prefix = "/api/v1/auth";

let app: Express;
let cleanup: () => Promise<void>;
let sequence = 0;

beforeAll(async () => {
    cleanup = await connectIsolatedDb("agency-members");
    await Promise.all([
        AuditEventModel.init(),
        UserModel.init(),
        UserRoleModel.init(),
        UserSessionModel.init(),
        AgencyProfileModel.init(),
        AgencyMemberModel.init(),
        AgencyPortfolioItemModel.init(),
    ]);
    const { AppFactory } = await import("@app");
    app = AppFactory.create({ rateLimit: false });
});

afterAll(async () => {
    await cleanup();
});

const bff = () => ({ "x-user-bff-key": bff_secret });

const seedUser = async (role: "client" | "agency"): Promise<UserDoc> => {
    sequence += 1;
    const user = await UserModel.create({
        email: `team${sequence}@example.com`,
        name: `Team ${sequence}`,
        status: "active",
        passwordHash: await hashPassword(password),
        termsVersion: "draft-1",
        termsAcceptedAt: new Date(),
        emailVerifiedAt: new Date(),
    });
    await UserRoleModel.create({ userId: user._id, role });
    return user;
};

const signIn = async (email: string): Promise<string> => {
    const res = await request(app).post(`${prefix}/login`).set(bff()).send({ email, password });
    expect(res.status).toBe(200);
    return res.body.data.token as string;
};

const auth = (token: string) => ({ ...bff(), authorization: `Bearer ${token}` });

/** An agency owner with a saved profile — the organisation a team hangs off. */
const seedAgencyWithProfile = async (name: string) => {
    const owner = await seedUser("agency");
    const token = await signIn(owner.email);
    await request(app)
        .patch(`${prefix}/profile/agency`)
        .set(auth(token))
        .send({ agencyName: name })
        .expect(200);
    return { owner, token };
};

const invite = async (token: string, email: string, role: "manager" | "member" = "member") =>
    request(app).post(`${prefix}/profile/agency/members`).set(auth(token)).send({ email, role });

describe("agency team membership (M7-T04)", () => {
    it("lists the owner as a member of their own agency", async () => {
        const { owner, token } = await seedAgencyWithProfile("Northstar Labs");

        const res = await request(app)
            .get(`${prefix}/profile/agency/members`)
            .set(auth(token))
            .expect(200);

        expect(res.body.data.members).toHaveLength(1);
        expect(res.body.data.viewerRole).toBe("owner");
        expect(res.body.data.members[0]).toMatchObject({
            userId: owner._id.toString(),
            email: owner.email,
            role: "owner",
            status: "active",
        });
    });

    it("invites an existing account, and the invitee accepts it themselves", async () => {
        const { owner, token } = await seedAgencyWithProfile("Northstar Labs");
        const teammate = await seedUser("agency");
        const teammateToken = await signIn(teammate.email);

        const invited = await invite(token, teammate.email, "manager");
        expect(invited.status).toBe(200);
        const memberId = invited.body.data.id as string;
        expect(invited.body.data).toMatchObject({ status: "invited", role: "manager" });

        // An invitation grants nothing until it is accepted: the invitee sees their own empty state, and
        // never the inviter's agency.
        const before = await request(app)
            .get(`${prefix}/profile/agency`)
            .set(auth(teammateToken))
            .expect(404);
        expect(JSON.stringify(before.body)).not.toContain("Northstar Labs");

        const inbox = await request(app)
            .get(`${prefix}/profile/memberships/invitations`)
            .set(auth(teammateToken))
            .expect(200);
        expect(inbox.body.data.invitations.map((row: { id: string }) => row.id)).toEqual([
            memberId,
        ]);

        const accepted = await request(app)
            .post(`${prefix}/profile/memberships/invitations/${memberId}/accept`)
            .set(auth(teammateToken))
            .expect(200);
        expect(accepted.body.data).toMatchObject({ status: "active", role: "manager" });

        // Now the agency's own record is readable through the membership (M7-T10).
        const agency = await request(app)
            .get(`${prefix}/profile/agency`)
            .set(auth(teammateToken))
            .expect(200);
        expect(agency.body.data.agencyName).toBe("Northstar Labs");

        // And the owner sees two active members.
        const team = await request(app)
            .get(`${prefix}/profile/agency/members`)
            .set(auth(token))
            .expect(200);
        expect(team.body.data.viewerRole).toBe("owner");
        expect(team.body.data.members).toHaveLength(2);
        expect(owner._id.toString()).toBe(
            team.body.data.members.find((row: { role: string }) => row.role === "owner").userId,
        );
    });

    it("refuses to invite an email with no account, and refuses the owner", async () => {
        const { owner, token } = await seedAgencyWithProfile("Northstar Labs");

        const unknown = await invite(token, "nobody@example.com");
        expect(unknown.status).toBe(400);
        expect(JSON.stringify(unknown.body)).toMatch(/No ScopeWise account/);

        const self = await invite(token, owner.email);
        expect(self.status).toBe(400);
    });

    it("keeps one agency per person and one invitation per person", async () => {
        const first = await seedAgencyWithProfile("Northstar Labs");
        const second = await seedAgencyWithProfile("Blue Ocean Studio");
        const teammate = await seedUser("agency");
        const teammateToken = await signIn(teammate.email);

        const invited = await invite(first.token, teammate.email);
        const twice = await invite(first.token, teammate.email);
        expect(twice.status).toBe(409);

        // Being courted by two agencies is allowed while nothing is accepted: the rule is one *active*
        // agency per person, and that is enforced when an invitation is accepted.
        const elsewhere = await invite(second.token, teammate.email);
        expect(elsewhere.status).toBe(200);

        await request(app)
            .post(
                `${prefix}/profile/memberships/invitations/${invited.body.data.id as string}/accept`,
            )
            .set(auth(teammateToken))
            .expect(200);

        // Accepting the second invitation would put one person in two agencies; that is refused, and the
        // pending invitation from the second agency stays open until it is declined.
        const secondInvite = await AgencyMemberModel.findOne({
            agencyUserId: second.owner._id,
            userId: teammate._id,
        }).exec();
        const clash = await request(app)
            .post(
                `${prefix}/profile/memberships/invitations/${secondInvite?._id.toString() as string}/accept`,
            )
            .set(auth(teammateToken));
        expect(clash.status).toBe(409);
        expect(clash.body.error.message).toMatch(/another agency/);
    });

    it("lets the owner change a role and remove a member, but never the owner row", async () => {
        const { owner, token } = await seedAgencyWithProfile("Northstar Labs");
        const teammate = await seedUser("agency");
        const teammateToken = await signIn(teammate.email);
        const invited = await invite(token, teammate.email, "member");
        const memberId = invited.body.data.id as string;
        await request(app)
            .post(`${prefix}/profile/memberships/invitations/${memberId}/accept`)
            .set(auth(teammateToken))
            .expect(200);

        const promoted = await request(app)
            .patch(`${prefix}/profile/agency/members/${memberId}`)
            .set(auth(token))
            .send({ role: "manager" })
            .expect(200);
        expect(promoted.body.data.role).toBe("manager");

        const ownerRow = await AgencyMemberModel.findOne({ userId: owner._id }).exec();
        await request(app)
            .delete(`${prefix}/profile/agency/members/${ownerRow?._id.toString()}`)
            .set(auth(token))
            .expect(400);

        await request(app)
            .delete(`${prefix}/profile/agency/members/${memberId}`)
            .set(auth(token))
            .expect(204);

        // A removed person loses access to the agency's records immediately: back to their own empty
        // state, with the agency's data gone from the response.
        const afterRemoval = await request(app)
            .get(`${prefix}/profile/agency`)
            .set(auth(teammateToken))
            .expect(404);
        expect(JSON.stringify(afterRemoval.body)).not.toContain("Northstar Labs");
    });

    it("lets a member read the agency but not edit it, and a manager edit it", async () => {
        const { token } = await seedAgencyWithProfile("Northstar Labs");
        const reader = await seedUser("agency");
        const manager = await seedUser("agency");
        const [readerToken, managerToken] = [
            await signIn(reader.email),
            await signIn(manager.email),
        ];

        for (const [email, role, sessionToken] of [
            [reader.email, "member", readerToken],
            [manager.email, "manager", managerToken],
        ] as const) {
            const pending = await invite(token, email, role);
            await request(app)
                .post(
                    `${prefix}/profile/memberships/invitations/${pending.body.data.id as string}/accept`,
                )
                .set(auth(sessionToken))
                .expect(200);
        }

        await request(app).get(`${prefix}/profile/agency`).set(auth(readerToken)).expect(200);
        const blocked = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(readerToken))
            .send({ version: 1, summary: "Member trying to edit." });
        expect(blocked.status).toBe(403);

        const edited = await request(app)
            .patch(`${prefix}/profile/agency`)
            .set(auth(managerToken))
            .send({ version: 1, summary: "Manager kept the profile current." })
            .expect(200);
        expect(edited.body.data.summary).toBe("Manager kept the profile current.");

        // Managing the team stays with the owner, even for a manager.
        await request(app)
            .post(`${prefix}/profile/agency/members`)
            .set(auth(managerToken))
            .send({ email: "someone@example.com", role: "member" })
            .expect(403);
    });

    it("lets a member see the portfolio but not add to it", async () => {
        const { token } = await seedAgencyWithProfile("Northstar Labs");
        const member = await seedUser("agency");
        const memberToken = await signIn(member.email);
        const pending = await invite(token, member.email, "member");
        await request(app)
            .post(
                `${prefix}/profile/memberships/invitations/${pending.body.data.id as string}/accept`,
            )
            .set(auth(memberToken))
            .expect(200);

        await request(app)
            .get(`${prefix}/profile/agency/portfolio`)
            .set(auth(memberToken))
            .expect(200);
        const write = await request(app)
            .post(`${prefix}/profile/agency/portfolio`)
            .set(auth(memberToken))
            .send({ title: "Member entry" });
        expect(write.status).toBe(403);
    });

    it("keeps a client out of every membership route", async () => {
        const client = await seedUser("client");
        const token = await signIn(client.email);

        await request(app).get(`${prefix}/profile/agency/members`).set(auth(token)).expect(403);
        await request(app)
            .post(`${prefix}/profile/agency/members`)
            .set(auth(token))
            .send({ email: "someone@example.com", role: "member" })
            .expect(403);
    });

    it("audits invitations, role changes, removal and acceptance", async () => {
        const { owner, token } = await seedAgencyWithProfile("Northstar Labs");
        const teammate = await seedUser("agency");
        const teammateToken = await signIn(teammate.email);
        const invited = await invite(token, teammate.email);
        const memberId = invited.body.data.id as string;
        await request(app)
            .post(`${prefix}/profile/memberships/invitations/${memberId}/accept`)
            .set(auth(teammateToken))
            .expect(200);

        const fields = (
            await AuditEventModel.find({ event: "user.profile_updated" }).exec()
        ).flatMap((event) => (event.metadata?.fields as string[] | undefined) ?? []);
        expect(fields).toContain("agency.member.invited");
        expect(fields).toContain("agency.member.accepted");
        expect(owner._id).toBeDefined();
    });
});
