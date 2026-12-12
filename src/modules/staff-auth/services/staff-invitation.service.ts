import { Types, type ClientSession } from "mongoose";
import { withTransaction } from "@shared/database/transaction.js";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { env } from "@config/env.js";
import {
    BadRequestError,
    ConflictError,
    ErrorCode,
    NotFoundError,
    ValidationError,
} from "@shared/errors/app.error.js";
import {
    invite_token_ttl_ms,
    type StaffRole,
} from "@modules/staff-auth/constants/staff-auth.constants.js";
import type { StaffDoc } from "@modules/staff-auth/models/staff.model.js";
import {
    staffRepository,
    type StaffRepository,
} from "@modules/staff-auth/repositories/staff.repository.js";
import {
    staffTokenRepository,
    type StaffTokenRepository,
} from "@modules/staff-auth/repositories/staff-token.repository.js";
import { hashPassword } from "@modules/staff-auth/services/password.service.js";
import {
    isStaffEmailAllowed,
    normalizeEmail,
    type EmailPolicyConfig,
} from "@modules/staff-auth/services/staff-email.policy.js";
import {
    staffMailService,
    type StaffMailService,
} from "@modules/staff-auth/services/staff-mail.service.js";
import { hashToken, issueToken } from "@modules/staff-auth/services/token.service.js";

const duplicate_key_code = 11_000;

export const invalidTokenError = (): BadRequestError =>
    new BadRequestError("This link is invalid or has expired.", { code: ErrorCode.INVALID_TOKEN });

export interface InviteActor {
    readonly id: string;
    readonly name?: string;
    readonly email: string;
}

export interface InviteResult {
    readonly staff: StaffDoc;
    readonly emailDelivered: boolean;
}

export class StaffInvitationService {
    constructor(
        private readonly staff: StaffRepository = staffRepository,
        private readonly tokens: StaffTokenRepository = staffTokenRepository,
        private readonly mail: StaffMailService = staffMailService,
        private readonly policy: () => EmailPolicyConfig = () => ({
            isProduction: env.isProduction,
            allowedDomains: env.STAFF_ALLOWED_EMAIL_DOMAINS,
        }),
        private readonly audit: AuditService = auditService,
    ) {}

    public async invite(
        input: { readonly email: string; readonly role: StaffRole },
        actor: InviteActor,
    ): Promise<InviteResult> {
        const email = normalizeEmail(input.email);
        if (!isStaffEmailAllowed(email, this.policy())) {
            throw new ValidationError([
                { field: "email", message: "This email domain is not allowed for staff." },
            ]);
        }

        const existing = await this.staff.findByEmail(email);
        if (existing) throw this.existsError(existing);

        const { staff, token } = await withTransaction(async (session) => {
            let created: StaffDoc;
            try {
                created = await this.staff.create(
                    {
                        email,
                        role: input.role,
                        status: "invited",
                        invitedBy: new Types.ObjectId(actor.id),
                    },
                    { session },
                );
            } catch (err) {
                if ((err as { code?: number }).code === duplicate_key_code) {
                    throw new ConflictError("A staff account with this email already exists.");
                }
                throw err;
            }
            const issued = await this.issueToken(created, session);
            await this.recordIssued("staff.invite_sent", created, actor, session);
            return { staff: created, token: issued };
        });

        return this.send(staff, token, actor);
    }

    public async resend(staffId: string, actor: InviteActor): Promise<InviteResult> {
        const { staff, token } = await withTransaction(async (session) => {
            const found = await this.staff.findById(staffId, undefined, { session });
            if (!found) throw new NotFoundError("Staff member not found");
            if (found.status !== "invited") {
                throw new ConflictError("Only pending invitations can be resent.");
            }
            const issued = await this.issueToken(found, session);
            await this.recordIssued("staff.invite_resent", found, actor, session);
            return { staff: found, token: issued };
        });

        return this.send(staff, token, actor);
    }

    public async inspect(token: string): Promise<{ email: string; role: StaffRole }> {
        const { staff } = await this.resolve(token);
        return { email: staff.email, role: staff.role };
    }

    public async accept(input: {
        readonly token: string;
        readonly name: string;
        readonly password: string;
    }): Promise<{ email: string }> {
        const { token, staff } = await this.resolve(input.token);
        const passwordHash = await hashPassword(input.password);

        await withTransaction(async (session) => {
            if (!(await this.tokens.markUsed(token._id, { session }))) throw invalidTokenError();

            const { modifiedCount } = await this.staff.updateMany(
                { _id: staff._id, status: "invited" },
                {
                    $set: {
                        name: input.name,
                        passwordHash,
                        status: "active",
                        passwordChangedAt: new Date(),
                    },
                },
                { session },
            );
            if (modifiedCount !== 1) throw invalidTokenError();

            await this.audit.record(
                {
                    event: "staff.invite_accepted",
                    actorId: staff._id,
                    targetType: "staff",
                    targetId: staff._id,
                    metadata: { role: staff.role },
                },
                { session },
            );
        });

        return { email: staff.email };
    }

    private async resolve(rawToken: string) {
        const token = await this.tokens.findUsable(hashToken(rawToken), "invite", new Date());
        const staff = token ? await this.staff.findById(token.staffId) : null;
        if (!token || staff?.status !== "invited") throw invalidTokenError();
        return { token, staff };
    }

    private async issueToken(staff: StaffDoc, session: ClientSession): Promise<string> {
        const { token, tokenHash } = issueToken();
        await this.tokens.deleteForStaff(staff._id, "invite", { session });
        await this.tokens.create(
            {
                staffId: staff._id,
                purpose: "invite",
                tokenHash,
                expiresAt: new Date(Date.now() + invite_token_ttl_ms),
            },
            { session },
        );
        return token;
    }

    private recordIssued(
        event: "staff.invite_sent" | "staff.invite_resent",
        staff: StaffDoc,
        actor: InviteActor,
        session: ClientSession,
    ): Promise<void> {
        return this.audit.record(
            {
                event,
                actorId: actor.id,
                targetType: "staff",
                targetId: staff._id,
                metadata: { role: staff.role },
            },
            { session },
        );
    }

    private async send(staff: StaffDoc, token: string, actor: InviteActor): Promise<InviteResult> {
        const emailDelivered = await this.mail.sendInvitation({
            to: staff.email,
            token,
            role: staff.role,
            invitedBy: actor.name ?? actor.email,
        });
        return { staff, emailDelivered };
    }

    private existsError(existing: StaffDoc): ConflictError {
        return new ConflictError(
            existing.status === "invited"
                ? "This email already has a pending invitation. Resend it instead."
                : "A staff account with this email already exists.",
        );
    }
}

export const staffInvitationService = new StaffInvitationService();
