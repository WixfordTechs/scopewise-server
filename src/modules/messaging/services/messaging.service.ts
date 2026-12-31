import { Types, type ClientSession } from "mongoose";
import { z } from "zod";
import { ConflictError, NotFoundError } from "@shared/errors/app.error.js";
import { decodeCursor, encodeCursor, seekCondition } from "@shared/http/pagination.js";
import { loadNames } from "@modules/delivery/services/names.js";
import { BidModel } from "@modules/marketplace/models/bid.model.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { queueNotice } from "@modules/marketplace/services/marketplace-notice.js";
import { IntroductionModel } from "@modules/marketplace/models/introduction.model.js";
import { flagOnRefusal } from "@modules/marketplace/services/contact-guard.js";
import { assertNoContact } from "@modules/marketplace/services/market-flow.service.js";
import { MessageModel } from "@modules/messaging/models/message.model.js";
import { MessageThreadModel } from "@modules/messaging/models/message-thread.model.js";
import { fileService } from "@modules/media/services/file.service.js";

export const messageTextSchema = z.string().trim().min(1, "Write a message.").max(2000);
export const sendMessageSchema = z
    .object({
        agencyId: z.string().optional(),
        text: messageTextSchema,
        /** A file uploaded against this project a moment earlier; it moves onto the message (R5-03). */
        fileId: z.string().trim().min(1).max(64).optional(),
    })
    .strict();
export const inboxQuerySchema = z
    .object({
        limit: z.coerce.number().int().min(1).max(50).default(30),
        cursor: z.string().trim().min(1).max(512).optional(),
        /** Which conversations: the live ones (default), the starred ones, or the archived ones. */
        folder: z.enum(["inbox", "starred", "archived"]).default("inbox"),
        /** Searches the project title and the last message. Text only, never a pattern. */
        q: z.string().trim().min(1).max(80).optional(),
    })
    .strict();
export const threadPrefsSchema = z
    .object({
        agencyId: z.string().optional(),
        starred: z.boolean().optional(),
        archived: z.boolean().optional(),
        /** A private note, kept per side. An empty string clears it. */
        note: z.string().trim().max(1000).optional(),
    })
    .strict();
export const readThreadSchema = z.object({ agencyId: z.string().optional() }).strict();
export const messagesQuerySchema = z
    .object({
        agencyId: z.string().optional(),
        limit: z.coerce.number().int().min(1).max(50).default(30),
        cursor: z.string().trim().min(1).max(512).optional(),
    })
    .strict();

const escapeRegex = (text: string): string => text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

const oid = (value: string): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value))
        throw new NotFoundError("That conversation does not exist.");
    return new Types.ObjectId(value);
};

interface Access {
    readonly projectId: Types.ObjectId;
    readonly clientId: Types.ObjectId;
    readonly agencyId: Types.ObjectId;
    readonly side: "client" | "agency";
    /** After a connection is approved or the agency is hired, contact details may be shared (X-MSG-01, D8). */
    readonly hired: boolean;
    readonly open: boolean;
}

/**
 * Messages between a project's client and the agencies that bid on it. Membership is checked first and a stranger
 * gets a 404 (J-12). A client talks to one agency at a time (`agencyId`); an agency only ever sees its own thread.
 */
export class MessagingService {
    private async access(
        userId: string,
        projectId: string,
        agencyId: string | undefined,
        session?: ClientSession,
    ): Promise<Access> {
        const sx = session ?? null;
        const project = await ProjectModel.findById(oid(projectId)).session(sx).lean().exec();
        if (!project) throw new NotFoundError("That conversation does not exist.");
        const isClient = project.clientId.toString() === userId;
        const agency = isClient ? (agencyId ? oid(agencyId) : null) : oid(userId);
        if (!agency) throw new NotFoundError("Choose an agency to talk to.");
        if (!isClient) {
            // An agency needs a live bid, or to be the hired agency.
            const bid = await BidModel.exists({
                projectId: project._id,
                agencyId: agency,
                status: { $in: ["submitted", "shortlisted", "won"] },
            }).session(sx);
            if (!bid) throw new NotFoundError("That conversation does not exist.");
        } else {
            const bid = await BidModel.exists({
                projectId: project._id,
                agencyId: agency,
                status: { $in: ["submitted", "shortlisted", "won", "rejected"] },
            }).session(sx);
            if (!bid) throw new NotFoundError("That conversation does not exist.");
        }
        return {
            projectId: project._id,
            clientId: project.clientId,
            agencyId: agency,
            side: isClient ? "client" : "agency",
            hired:
                (project.agencyId?.equals(agency) ?? false) ||
                (await IntroductionModel.exists({
                    projectId: project._id,
                    agencyId: agency,
                }).session(sx)) !== null,
            open: project.status === "published" || project.status === "closed",
        };
    }

    public async threads(userId: string, projectId: string) {
        const project = await ProjectModel.findById(oid(projectId)).lean().exec();
        if (!project) throw new NotFoundError("That conversation does not exist.");
        const isClient = project.clientId.toString() === userId;
        const bids = await BidModel.find({
            projectId: project._id,
            ...(isClient ? {} : { agencyId: oid(userId) }),
            status: { $in: ["submitted", "shortlisted", "won", "rejected"] },
        })
            .select({ agencyId: 1 })
            .lean()
            .exec();
        if (!isClient && bids.length === 0)
            throw new NotFoundError("That conversation does not exist.");
        const agencyIds = [...new Set(bids.map((b) => b.agencyId.toString()))].map(
            (id) => new Types.ObjectId(id),
        );
        const threads = await MessageThreadModel.find({
            projectId: project._id,
            agencyId: { $in: agencyIds },
        })
            .lean()
            .exec();
        const byAgency = new Map(threads.map((t) => [t.agencyId.toString(), t]));
        const names = await loadNames([], agencyIds);
        return {
            threads: agencyIds
                .map((agencyId) => {
                    const t = byAgency.get(agencyId.toString());
                    return {
                        agencyId: agencyId.toString(),
                        agency: names.agency(agencyId),
                        lastText: t?.lastText ?? "",
                        lastAt: t?.lastAt.toISOString() ?? null,
                        unread: (isClient ? t?.unreadClient : t?.unreadAgency) ?? 0,
                    };
                })
                .sort((a, b) => (b.lastAt ?? "").localeCompare(a.lastAt ?? "")),
        };
    }

    /** Every conversation the caller is in, most recent first, a page at a time. */
    public async inbox(
        userId: string,
        query: {
            limit: number;
            cursor?: string | undefined;
            folder: "inbox" | "starred" | "archived";
            q?: string | undefined;
        },
    ) {
        const me = oid(userId);
        const conditions: Record<string, unknown>[] = [
            { $or: [{ clientId: me }, { agencyId: me }] },
        ];
        // Each side keeps its own flags; "mine" is whichever side the caller is on in that thread.
        const mineClient = { clientId: me };
        if (query.folder === "starred") {
            conditions.push({
                $or: [
                    { ...mineClient, starredClient: true, archivedClient: false },
                    { agencyId: me, starredAgency: true, archivedAgency: false },
                ],
            });
        } else if (query.folder === "archived") {
            conditions.push({
                $or: [
                    { ...mineClient, archivedClient: true },
                    { agencyId: me, archivedAgency: true },
                ],
            });
        } else {
            conditions.push({
                $or: [
                    { ...mineClient, archivedClient: false },
                    { agencyId: me, archivedAgency: false },
                ],
            });
        }
        if (query.q) {
            const text = { $regex: escapeRegex(query.q), $options: "i" };
            const titled = await ProjectModel.find({
                $or: [{ clientId: me }, { agencyId: me }],
                title: text,
            })
                .select({ _id: 1 })
                .limit(200)
                .lean()
                .exec();
            // A word from any message in the conversation finds it, not only the last line: the search looks
            // inside this caller's own conversations, bounded to 500 matching messages.
            const mineThreads = await MessageThreadModel.find({
                $or: [{ clientId: me }, { agencyId: me }],
            })
                .select({ projectId: 1, agencyId: 1 })
                .lean()
                .exec();
            const said = mineThreads.length
                ? await MessageModel.find({
                      $or: [{ text }, { "files.filename": text }],
                      $and: [
                          {
                              $or: mineThreads.map((t) => ({
                                  projectId: t.projectId,
                                  agencyId: t.agencyId,
                              })),
                          },
                      ],
                  })
                      .select({ projectId: 1, agencyId: 1 })
                      .limit(500)
                      .lean()
                      .exec()
                : [];
            conditions.push({
                $or: [
                    { lastText: text },
                    { projectId: { $in: titled.map((p) => p._id) } },
                    ...said.map((s) => ({ projectId: s.projectId, agencyId: s.agencyId })),
                ],
            });
        }
        if (query.cursor) {
            const cursor = decodeCursor(query.cursor, ["at", "id"] as const);
            conditions.push(
                seekCondition({
                    field: "lastAt",
                    direction: "desc",
                    value: new Date(String(cursor.at)),
                    id: new Types.ObjectId(String(cursor.id)),
                }),
            );
        }
        const rows = await MessageThreadModel.find({ $and: conditions })
            .sort({ lastAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .lean()
            .exec();
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        const [projects, introduced, names] = await Promise.all([
            ProjectModel.find({ _id: { $in: page.map((t) => t.projectId) } })
                .select({ title: 1 })
                .lean()
                .exec(),
            page.length === 0
                ? Promise.resolve([])
                : IntroductionModel.find({
                      $or: page.map((t) => ({ projectId: t.projectId, agencyId: t.agencyId })),
                  })
                      .select({ projectId: 1, agencyId: 1 })
                      .lean()
                      .exec(),
            loadNames(
                page.map((t) => t.clientId),
                page.map((t) => t.agencyId),
            ),
        ]);
        const title = new Map(projects.map((p) => [p._id.toString(), p.title]));
        const known = new Set(
            introduced.map((i) => `${i.projectId.toString()}:${i.agencyId.toString()}`),
        );
        return {
            threads: page.map((t) => {
                const asClient = t.clientId.equals(me);
                return {
                    projectId: t.projectId.toString(),
                    project: title.get(t.projectId.toString()) ?? "Project",
                    agencyId: t.agencyId.toString(),
                    // An agency learns the client's name only once a connection is approved or it is hired (N-PROF-01).
                    counterpart: asClient
                        ? names.agency(t.agencyId)
                        : known.has(`${t.projectId.toString()}:${t.agencyId.toString()}`)
                          ? names.user(t.clientId)
                          : "The client",
                    lastText: t.lastText,
                    lastAt: t.lastAt.toISOString(),
                    unread: asClient ? t.unreadClient : t.unreadAgency,
                    starred: asClient ? t.starredClient : t.starredAgency,
                    archived: asClient ? t.archivedClient : t.archivedAgency,
                    note: (asClient ? t.noteClient : t.noteAgency) ?? "",
                };
            }),
            next:
                rows.length > query.limit && last
                    ? encodeCursor({ at: last.lastAt.toISOString(), id: last._id.toString() })
                    : null,
        };
    }

    /** Newest first, a page at a time, so a long conversation never loads whole. */
    public async messages(
        userId: string,
        projectId: string,
        query: z.infer<typeof messagesQuerySchema>,
    ) {
        const a = await this.access(userId, projectId, query.agencyId);
        const conditions: Record<string, unknown>[] = [
            { projectId: a.projectId, agencyId: a.agencyId },
        ];
        if (query.cursor) {
            const cursor = decodeCursor(query.cursor, ["at", "id"] as const);
            conditions.push(
                seekCondition({
                    field: "createdAt",
                    direction: "desc",
                    value: new Date(String(cursor.at)),
                    id: new Types.ObjectId(String(cursor.id)),
                }),
            );
        }
        const rows = await MessageModel.find({ $and: conditions })
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .lean()
            .exec();
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        // A file's stored address is not a deliverable link: every read mints a fresh short-lived one (X-FILE-02).
        const links = await fileService.linksFor(
            page.flatMap((m) => (m.files ?? []).map((file) => file.attachmentId.toString())),
        );
        return {
            messages: page.map((m) => ({
                id: m._id.toString(),
                mine: m.senderId.toString() === userId,
                text: m.text,
                at: m.createdAt.toISOString(),
                files: (m.files ?? []).map((file) => {
                    const link = links.get(file.attachmentId.toString());
                    return {
                        id: file.attachmentId.toString(),
                        filename: file.filename,
                        url: link?.url ?? file.url,
                        urlExpiresAt: link?.urlExpiresAt ?? null,
                        contentType: file.contentType,
                        bytes: file.bytes,
                    };
                }),
            })),
            next:
                rows.length > query.limit && last
                    ? encodeCursor({ at: last.createdAt.toISOString(), id: last._id.toString() })
                    : null,
            open: a.open,
        };
    }

    public async send(
        userId: string,
        projectId: string,
        input: { agencyId?: string | undefined; text: string; fileId?: string | undefined },
        session: ClientSession,
    ): Promise<string> {
        const a = await this.access(userId, projectId, input.agencyId, session);
        if (!a.open) throw new ConflictError("This project is not open for messages.");
        if (!a.hired) {
            const refuse = () => assertNoContact({ text: input.text });
            // D8: only an agency's refused attempts are counted; the third raises a flag for staff.
            if (a.side === "agency") {
                await flagOnRefusal(
                    a.agencyId.toString(),
                    { location: "Message", projectId: a.projectId },
                    refuse,
                );
            } else refuse();
        }
        const [message] = await MessageModel.create(
            [
                {
                    projectId: a.projectId,
                    agencyId: a.agencyId,
                    senderId: oid(userId),
                    text: input.text,
                },
            ],
            { session },
        );
        // A file rides on the message: the bytes were uploaded against the project, and this moves them onto the
        // message so the file's life follows the record's and both sides can see it in the thread (R5-03).
        if (input.fileId !== undefined) {
            const file = await fileService.attach(
                {
                    fileId: input.fileId,
                    ownerId: userId,
                    projectId: a.projectId,
                    resource: { type: "message", id: message!._id },
                },
                session,
            );
            await MessageModel.updateOne(
                { _id: message!._id },
                {
                    $push: {
                        files: {
                            attachmentId: new Types.ObjectId(file.id),
                            filename: file.filename,
                            url: file.url,
                            contentType: file.contentType,
                            bytes: file.bytes,
                        },
                    },
                },
                { session },
            ).exec();
        }
        const otherUnread = a.side === "client" ? "unreadAgency" : "unreadClient";
        const before = await MessageThreadModel.findOneAndUpdate(
            { projectId: a.projectId, agencyId: a.agencyId },
            {
                $setOnInsert: { clientId: a.clientId },
                $set: {
                    lastText: input.text.slice(0, 200),
                    lastAt: message!.createdAt,
                    // A new message brings an archived conversation back for the person receiving it.
                    [a.side === "client" ? "archivedAgency" : "archivedClient"]: false,
                },
                $inc: { [otherUnread]: 1 },
            },
            { upsert: true, returnDocument: "before", session },
        ).exec();
        // One notice per unread run, so a burst of messages is one bell, not twenty.
        const wasUnread = before ? before[otherUnread] : 0;
        if (wasUnread === 0) {
            await queueNotice(
                {
                    userId: (a.side === "client" ? a.agencyId : a.clientId).toString(),
                    kind: "message",
                    title: "New message",
                    subtitle: "You have a new message on one of your projects.",
                    key: `message:${a.projectId.toString()}:${a.agencyId.toString()}:${message!._id.toString()}`,
                },
                session,
            );
        }
        return message!._id.toString();
    }

    public async markRead(
        userId: string,
        projectId: string,
        input: { agencyId?: string | undefined },
        session: ClientSession,
    ): Promise<void> {
        const a = await this.access(userId, projectId, input.agencyId, session);
        await MessageThreadModel.updateOne(
            { projectId: a.projectId, agencyId: a.agencyId },
            { $set: { [a.side === "client" ? "unreadClient" : "unreadAgency"]: 0 } },
            { session },
        ).exec();
    }

    /** The caller's own star, archive flag and private note on one conversation. Nothing here is visible to the other side. */
    public async setPrefs(
        userId: string,
        projectId: string,
        input: {
            agencyId?: string | undefined;
            starred?: boolean | undefined;
            archived?: boolean | undefined;
            note?: string | undefined;
        },
        session: ClientSession,
    ): Promise<void> {
        const a = await this.access(userId, projectId, input.agencyId, session);
        const side = a.side === "client" ? "Client" : "Agency";
        const set: Record<string, unknown> = {};
        if (input.starred !== undefined) set[`starred${side}`] = input.starred;
        if (input.archived !== undefined) set[`archived${side}`] = input.archived;
        if (input.note !== undefined) set[`note${side}`] = input.note;
        if (Object.keys(set).length === 0) return;
        const result = await MessageThreadModel.updateOne(
            { projectId: a.projectId, agencyId: a.agencyId },
            { $set: set },
            { session },
        ).exec();
        if (result.matchedCount === 0) {
            throw new ConflictError("Start the conversation before starring or archiving it.");
        }
    }

    /** Unread messages across every conversation the caller is in, for the bell. */
    public async unread(userId: string): Promise<{ unread: number }> {
        const id = oid(userId);
        const [asClient, asAgency] = await Promise.all([
            MessageThreadModel.aggregate<{ n: number }>([
                { $match: { clientId: id } },
                { $group: { _id: null, n: { $sum: "$unreadClient" } } },
            ]).exec(),
            MessageThreadModel.aggregate<{ n: number }>([
                { $match: { agencyId: id } },
                { $group: { _id: null, n: { $sum: "$unreadAgency" } } },
            ]).exec(),
        ]);
        return { unread: (asClient[0]?.n ?? 0) + (asAgency[0]?.n ?? 0) };
    }
}

export const messagingService = new MessagingService();
