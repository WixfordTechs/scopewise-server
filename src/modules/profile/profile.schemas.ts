import { z } from "zod";
import { agency_member_roles } from "@modules/profile/models/agency-member.model.js";
import {
    client_budget_bands,
    verification_checks,
    verification_statuses,
} from "@modules/profile/models/client-profile.model.js";

/**
 * Client marketplace profile API shape (M7-T02, N-PROF-01).
 *
 * Validation only covers what is a data error (lengths, enums, ordering). Business policy lives in the
 * service: contact data is refused by the filter, not by a regex in the schema, so the message can say
 * which field and why.
 */

const text = (max: number, label: string) =>
    z.string().trim().min(1, `${label} is required.`).max(max);
const optionalText = (max: number) => z.string().trim().max(max).nullable().optional();

export const verificationReadSchema = z
    .object({
        status: z.enum(verification_statuses),
        tier: z.enum(["listed", "verified", "proven"]),
        checks: z.record(
            z.enum(verification_checks),
            z.union([z.literal(0), z.literal(1), z.literal(2)]),
        ),
        submittedAt: z.iso.datetime().nullable(),
        reviewedAt: z.iso.datetime().nullable(),
    })
    .strict();

export const clientProfileSchema = z
    .object({
        id: z.string(),
        version: z.number().int().min(1),
        displayName: z.string(),
        company: z.string().nullable(),
        country: z.string().nullable(),
        city: z.string().nullable(),
        timezone: z.string().nullable(),
        bio: z.string().nullable(),
        verification: verificationReadSchema,
        completeness: z.number().int().min(0).max(100),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
    })
    .strict();

/**
 * What anyone but the owner and staff may see (M7-T11/M10 will render this): no budget band, no email,
 * no verification internals beyond the public badge.
 */
export const clientProfilePublicSchema = z
    .object({
        displayName: z.string(),
        company: z.string().nullable(),
        country: z.string().nullable(),
        city: z.string().nullable(),
        bio: z.string().nullable(),
        verification: z.object({
            status: z.enum(verification_statuses),
            tier: z.enum(["listed", "verified", "proven"]),
        }),
    })
    .strict();

/**
 * Every field is optional: the client sends what they changed. `null` clears a field.
 * `version` is required once a profile exists, so two devices cannot overwrite each other.
 */
export const updateClientProfileSchema = z
    .object({
        version: z.number().int().min(1).optional(),
        displayName: text(120, "A display name").optional(),
        company: optionalText(120),
        country: optionalText(64),
        city: optionalText(64),
        timezone: optionalText(64),
        bio: optionalText(600),
        /** Accepted only so the refusal can name the field instead of dropping it (N-PROF-01 Q1). */
        typicalBudgetBand: z.enum(client_budget_bands).nullable().optional(),
    })
    .strict()
    .refine((value) => value.typicalBudgetBand === undefined, {
        message: "The budget band is set by ScopeWise staff and cannot be changed here.",
        path: ["typicalBudgetBand"],
    })
    .refine((value) => Object.keys(value).some((key) => key !== "version"), {
        message: "Send at least one field to change.",
    });

export type ClientProfileView = z.infer<typeof clientProfileSchema>;
export type ClientProfilePublic = z.infer<typeof clientProfilePublicSchema>;
export type UpdateClientProfileInput = z.infer<typeof updateClientProfileSchema>;

/* ── Agency profile (M7-T03, N-PROF-01) ─────────────────────────────────────────────────────────── */

const money = z.number().int().min(0).max(1_000_000_000);
const keyArray = (max: number, label: string) =>
    z.array(z.string().trim().min(1).max(64)).max(max, label);

/**
 * What an agency sends. `tier` and `verification` are **not** here: they are staff-owned (M8), so an
 * agency cannot promote itself by writing a field it does not own.
 */
export const updateAgencyProfileSchema = z
    .object({
        version: z.number().int().min(1).optional(),
        agencyName: text(120, "An agency name").optional(),
        /** A deliberate change only: existing links keep working because an old slug is never reused. */
        slug: z
            .string()
            .trim()
            .toLowerCase()
            .min(3)
            .max(120)
            .regex(
                /^[a-z0-9]+(?:-[a-z0-9]+)*$/,
                "Use lowercase letters, numbers and single dashes.",
            )
            .optional(),
        city: optionalText(64),
        country: optionalText(64),
        stack: keyArray(12, "Pick at most 12 technologies.").optional(),
        domains: keyArray(6, "Pick at most 6 domains.").optional(),
        skills: keyArray(20, "Pick at most 20 skills.").optional(),
        minimumProjectMinor: money.nullable().optional(),
        rateRange: z
            .object({ minMinor: money, maxMinor: money })
            .strict()
            .refine((range) => range.minMinor <= range.maxMinor, {
                message: "The minimum rate cannot be above the maximum.",
                path: ["maxMinor"],
            })
            .nullable()
            .optional(),
        capacity: z
            .object({
                concurrentProjects: z.number().int().min(1).max(20),
                availableFrom: z.iso.datetime().nullable().optional(),
            })
            .strict()
            .nullable()
            .optional(),
        teamSize: z.number().int().min(1).max(200).nullable().optional(),
        yearsActive: z.number().int().min(0).max(60).nullable().optional(),
        summary: optionalText(1200),
    })
    .strict()
    .refine((value) => Object.keys(value).some((key) => key !== "version"), {
        message: "Send at least one field to change.",
    });

/** The owner's own view; includes the staff-only fields so an agency can keep them current. */
export const agencyProfileSchema = z
    .object({
        id: z.string(),
        version: z.number().int().min(1),
        slug: z.string(),
        publicUrl: z.string(),
        agencyName: z.string(),
        city: z.string().nullable(),
        country: z.string().nullable(),
        tier: z.enum(["listed", "verified", "proven"]),
        completedProjects: z.number().int().min(0),
        stack: z.array(z.string()),
        domains: z.array(z.string()),
        skills: z.array(z.string()),
        minimumProjectMinor: z.number().int().nullable(),
        rateRange: z
            .object({ minMinor: z.number().int(), maxMinor: z.number().int() })
            .strict()
            .nullable(),
        capacity: z
            .object({
                concurrentProjects: z.number().int(),
                availableFrom: z.iso.datetime().nullable(),
            })
            .strict()
            .nullable(),
        teamSize: z.number().int().nullable(),
        yearsActive: z.number().int().nullable(),
        summary: z.string().nullable(),
        verification: verificationReadSchema,
        completeness: z.number().int().min(0).max(100),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
    })
    .strict();

/** What a marketplace page may show: no rates, no verification internals (Q6). */
export const agencyProfilePublicSchema = z
    .object({
        slug: z.string(),
        agencyName: z.string(),
        city: z.string().nullable(),
        country: z.string().nullable(),
        tier: z.enum(["listed", "verified", "proven"]),
        completedProjects: z.number().int().min(0),
        stack: z.array(z.string()),
        domains: z.array(z.string()),
        skills: z.array(z.string()),
        minimumProjectMinor: z.number().int().nullable(),
        capacity: z
            .object({
                concurrentProjects: z.number().int(),
                availableFrom: z.iso.datetime().nullable(),
            })
            .strict()
            .nullable(),
        teamSize: z.number().int().nullable(),
        yearsActive: z.number().int().nullable(),
        summary: z.string().nullable(),
        verificationStatus: z.enum(verification_statuses),
        /** Published client reviews (X-MKT-03): the average, how many, and the newest few. Never the client. */
        reviews: z
            .object({
                count: z.number().int().min(0),
                average: z.number().nullable(),
                recent: z.array(
                    z
                        .object({
                            stars: z.number().int(),
                            text: z.string(),
                            at: z.iso.datetime(),
                        })
                        .strict(),
                ),
            })
            .strict(),
    })
    .strict();

export type AgencyProfileView = z.infer<typeof agencyProfileSchema>;
export type AgencyProfilePublic = z.infer<typeof agencyProfilePublicSchema>;
export type UpdateAgencyProfileInput = z.infer<typeof updateAgencyProfileSchema>;

/* ── Verification read model (M7-T07) ───────────────────────────────────────────────────────────── */

export const verificationSummarySchema = z
    .object({
        status: z.enum(verification_statuses),
        statusLabel: z.string(),
        tier: z.enum(["listed", "verified", "proven"]),
        checks: z.array(
            z
                .object({
                    key: z.enum(verification_checks),
                    label: z.string(),
                    state: z.union([z.literal(0), z.literal(1), z.literal(2)]),
                    stateLabel: z.string(),
                })
                .strict(),
        ),
        completed: z.number().int().min(0),
        total: z.number().int().min(1),
        pending: z.array(
            z
                .object({
                    key: z.enum(verification_checks),
                    label: z.string(),
                    state: z.union([z.literal(0), z.literal(1), z.literal(2)]),
                    stateLabel: z.string(),
                })
                .strict(),
        ),
        nextStep: z
            .object({
                key: z.enum(verification_checks),
                label: z.string(),
                state: z.union([z.literal(0), z.literal(1), z.literal(2)]),
                stateLabel: z.string(),
            })
            .strict()
            .nullable(),
        submittedAt: z.iso.datetime().nullable(),
        reviewedAt: z.iso.datetime().nullable(),
        applicationId: z.string().nullable(),
        decisionReason: z.string().nullable(),
        reapplyEligibleAt: z.iso.datetime().nullable(),
        suspended: z.boolean(),
    })
    .strict();

export type VerificationSummaryView = z.infer<typeof verificationSummarySchema>;

/* ── Agency portfolio items (M7-T05) ────────────────────────────────────────────────────────────── */

const portfolioText = (max: number, label: string) => z.string().trim().min(1, label).max(max);

export const portfolioItemSchema = z
    .object({
        id: z.string(),
        position: z.number().int().min(0),
        title: z.string(),
        summary: z.string().nullable(),
        outcome: z.string().nullable(),
        domainKeys: z.array(z.string()),
        skillKeys: z.array(z.string()),
        media: z.array(
            z
                .object({
                    mediaId: z.string(),
                    caption: z.string().nullable(),
                    /** The stored file, so a page does not have to look up each media row itself. */
                    url: z.string().nullable(),
                })
                .strict(),
        ),
        createdAt: z.iso.datetime(),
        updatedAt: z.iso.datetime(),
    })
    .strict();

export const portfolioListSchema = z.object({ items: z.array(portfolioItemSchema) });

/** Files are references to media rows the agency owns; a bare URL is not accepted (X-FILE-02). */
export const portfolioMediaInputSchema = z
    .object({
        mediaId: z.string().trim().min(1),
        caption: z.string().trim().max(160).nullable().optional(),
    })
    .strict();

export const createPortfolioItemSchema = z
    .object({
        title: portfolioText(120, "Give the project a title."),
        summary: portfolioText(600, "A summary cannot be empty.").nullable().optional(),
        outcome: portfolioText(300, "An outcome cannot be empty.").nullable().optional(),
        domainKeys: z.array(z.string().trim().min(1).max(64)).max(6).optional(),
        skillKeys: z.array(z.string().trim().min(1).max(64)).max(20).optional(),
        media: z.array(portfolioMediaInputSchema).max(6).optional(),
        /** Optional explicit slot; otherwise the entry is appended. */
        position: z.number().int().min(0).max(12).optional(),
    })
    .strict();

export const updatePortfolioItemSchema = createPortfolioItemSchema
    .partial()
    .refine((value) => Object.keys(value).length > 0, {
        message: "Send at least one field to change.",
    });

export type PortfolioItemView = z.infer<typeof portfolioItemSchema>;
export type PortfolioList = z.infer<typeof portfolioListSchema>;
export type CreatePortfolioItemInput = z.infer<typeof createPortfolioItemSchema>;
export type UpdatePortfolioItemInput = z.infer<typeof updatePortfolioItemSchema>;

/* ── Agency members (M7-T04) ────────────────────────────────────────────────────────────────────── */

export const agencyMemberSchema = z
    .object({
        id: z.string(),
        userId: z.string(),
        email: z.string(),
        role: z.enum(["owner", "manager", "member"]),
        status: z.enum(["invited", "active", "removed"]),
        invitedAt: z.iso.datetime(),
        joinedAt: z.iso.datetime().nullable(),
    })
    .strict();

/**
 * `viewerRole` is the caller's own role in the agency, so a screen can show the controls that will
 * actually work instead of offering buttons that always answer 403.
 */
export const agencyMemberListSchema = z.object({
    members: z.array(agencyMemberSchema),
    viewerRole: z.enum(agency_member_roles),
});
export const agencyInvitationListSchema = z.object({ invitations: z.array(agencyMemberSchema) });

/** Only an account that already exists can be invited; the email flow itself is M12. */
export const inviteAgencyMemberSchema = z
    .object({
        email: z.string().trim().toLowerCase().email("Enter a valid email address.").max(254),
        role: z.enum(["manager", "member"]).default("member"),
    })
    .strict();

export const changeAgencyMemberRoleSchema = z
    .object({ role: z.enum(["manager", "member"]) })
    .strict();

export type AgencyMemberView = z.infer<typeof agencyMemberSchema>;
export type AgencyMemberList = z.infer<typeof agencyMemberListSchema>;
export type InviteAgencyMemberInput = z.infer<typeof inviteAgencyMemberSchema>;
export type ChangeAgencyMemberRoleInput = z.infer<typeof changeAgencyMemberRoleSchema>;

/* ── Profile media uploads (portfolio / verification evidence) ─────────────────────────────────── */

export const profile_media_purposes = ["portfolio", "verification"] as const;
export const profileMediaPurposeSchema = z.enum(profile_media_purposes);
export type ProfileMediaPurpose = z.infer<typeof profileMediaPurposeSchema>;

export const profileMediaViewSchema = z
    .object({
        mediaId: z.string(),
        filename: z.string(),
        contentType: z.string(),
        bytes: z.number().int().min(1),
        purpose: profileMediaPurposeSchema,
        /** Only portfolio media is public; verification evidence stays private behind staff access. */
        url: z.string().nullable(),
    })
    .strict();
export type ProfileMediaView = z.infer<typeof profileMediaViewSchema>;
