import { Types, type ClientSession } from "mongoose";
import { z } from "zod";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, NotFoundError, VersionConflictError } from "@shared/errors/app.error.js";
import { LegalPageModel } from "@modules/settings/models/legal-page.model.js";
import { legal_pages, legal_titles, type LegalPageKey } from "@modules/settings/legal.constants.js";

const text = z.string().trim().min(20, "Write at least 20 characters.").max(60_000);
export const saveLegalDraftSchema = z
    .object({
        /** 0 for the first draft; otherwise the revision this edit started from. */
        revision: z.number().int().min(0),
        en: text,
        bn: text,
    })
    .strict();
export const publishLegalSchema = z
    .object({
        revision: z.number().int().min(1),
        note: z.string().trim().max(300).default(""),
    })
    .strict();
export const legalPageParamSchema = z.enum(legal_pages);

const iso = z.iso.datetime();
export const legalStaffSchema = z
    .object({
        pages: z.array(
            z
                .object({
                    page: z.enum(legal_pages),
                    title: z.string(),
                    publishedVersion: z.number().int(),
                    publishedAt: iso.nullable(),
                    /** Pass this as `revision` when saving the next draft. */
                    revision: z.number().int(),
                    draft: z
                        .object({
                            en: z.string(),
                            bn: z.string(),
                            savedAt: iso,
                            revision: z.number().int(),
                        })
                        .strict()
                        .nullable(),
                    published: z.object({ en: z.string(), bn: z.string() }).strict().nullable(),
                })
                .strict(),
        ),
    })
    .strict();
export const legalPublicSchema = z
    .object({
        page: z.enum(legal_pages),
        title: z.string(),
        version: z.number().int(),
        publishedAt: iso,
        en: z.string(),
        bn: z.string(),
    })
    .strict();

/** Draft → publish for the legal pages (S-01). Each publish is a new immutable version; the draft is cleared. */
export class LegalService {
    constructor(private readonly audit: AuditService = auditService) {}

    public async snapshot(session?: ClientSession) {
        const rows = await LegalPageModel.find()
            .session(session ?? null)
            .lean()
            .exec();
        const by = new Map(rows.map((r) => [r.page, r]));
        return {
            pages: legal_pages.map((page) => {
                const row = by.get(page);
                const latest = row?.history[row.history.length - 1];
                return {
                    page,
                    title: legal_titles[page],
                    publishedVersion: row?.publishedVersion ?? 0,
                    revision: row?.draftRevision ?? 0,
                    publishedAt: latest?.publishedAt.toISOString() ?? null,
                    draft: row?.draft
                        ? {
                              en: row.draft.en,
                              bn: row.draft.bn,
                              savedAt: row.draft.savedAt.toISOString(),
                              revision: row.draftRevision,
                          }
                        : null,
                    published: latest ? { en: latest.en, bn: latest.bn } : null,
                };
            }),
        };
    }

    /** The public read: only a published version is ever returned. */
    public async published(page: LegalPageKey) {
        const row = await LegalPageModel.findOne({ page }).lean().exec();
        const latest = row?.history[row.history.length - 1];
        if (!row || !latest) throw new NotFoundError("This page has not been published yet.");
        return {
            page,
            title: legal_titles[page],
            version: latest.version,
            publishedAt: latest.publishedAt.toISOString(),
            en: latest.en,
            bn: latest.bn,
        };
    }

    public async saveDraft(
        actorId: string,
        page: LegalPageKey,
        input: z.infer<typeof saveLegalDraftSchema>,
        session: ClientSession,
    ) {
        const by = new Types.ObjectId(actorId);
        const draft = { en: input.en, bn: input.bn, savedAt: new Date(), savedBy: by };
        let row;
        if (input.revision === 0) {
            // Only creates the row when it does not exist yet, or when it has no draft at all.
            row = await LegalPageModel.findOneAndUpdate(
                { page, draftRevision: 0 },
                { $set: { draft, draftRevision: 1 }, $setOnInsert: { page } },
                { upsert: true, returnDocument: "after", session },
            )
                .exec()
                .catch((error: { code?: number }) => {
                    if (error.code === 11000) return null;
                    throw error;
                });
        } else {
            row = await LegalPageModel.findOneAndUpdate(
                { page, draftRevision: input.revision },
                { $set: { draft }, $inc: { draftRevision: 1 } },
                { returnDocument: "after", session },
            ).exec();
        }
        if (!row)
            throw new VersionConflictError("Someone else changed this draft. Reload to see it.");
        await this.audit.record(
            {
                event: "settings.legal_draft_saved",
                actorId,
                targetType: "settings",
                targetId: row._id.toString(),
                metadata: { page, revision: row.draftRevision },
            },
            { session },
        );
        return this.snapshot(session);
    }

    public async publish(
        actorId: string,
        page: LegalPageKey,
        input: z.infer<typeof publishLegalSchema>,
        session: ClientSession,
    ) {
        const row = await LegalPageModel.findOne({ page }).session(session).exec();
        if (!row?.draft) throw new ConflictError("There is no draft to publish.");
        if (row.draftRevision !== input.revision) {
            throw new VersionConflictError(
                "The draft changed after you opened it. Reload to review it.",
            );
        }
        const version = row.publishedVersion + 1;
        const res = await LegalPageModel.updateOne(
            { _id: row._id, draftRevision: input.revision, publishedVersion: row.publishedVersion },
            {
                $set: { draft: null, publishedVersion: version },
                $push: {
                    history: {
                        version,
                        en: row.draft.en,
                        bn: row.draft.bn,
                        publishedAt: new Date(),
                        publishedBy: new Types.ObjectId(actorId),
                        note: input.note,
                    },
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new VersionConflictError("That page was just changed. Reload and try again.");
        await this.audit.record(
            {
                event: "settings.legal_published",
                actorId,
                targetType: "settings",
                targetId: row._id.toString(),
                metadata: { page, version },
            },
            { session },
        );
        return this.snapshot(session);
    }
}

export const legalService = new LegalService();
