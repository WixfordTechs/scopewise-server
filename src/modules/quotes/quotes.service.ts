import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, NotFoundError } from "@shared/errors/app.error.js";
import { encodeCursor, decodeCursor, seekCondition } from "@shared/http/pagination.js";
import { hashToken, issueToken } from "@shared/security/token.service.js";
import { subscriptionGate, type SubscriptionGate } from "@modules/marketplace/subscription-gate.js";
import { loadNames } from "@modules/delivery/services/names.js";
import {
    QuoteModel,
    type QuoteDoc,
    type QuoteFeature,
    type QuoteVersion,
} from "@modules/quotes/models/quote.model.js";
import {
    quote_features_max,
    quote_link_days,
    quote_versions_max,
} from "@modules/quotes/quotes.constants.js";

const day_ms = 24 * 60 * 60 * 1000;
const oid = (value: string, what = "That quote"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

export interface QuoteInput {
    title?: string;
    clientName?: string;
    clientCompany?: string;
    summary?: string;
    features?: QuoteFeature[];
    note?: string;
}

const totalOf = (features: readonly QuoteFeature[]): number =>
    features.reduce((sum, feature) => sum + feature.amountMinor, 0);

/** A version of a quote built from the input laid over the previous version; a first version fills every field. */
const versionOf = (
    input: QuoteInput,
    previous: QuoteVersion | undefined,
    number: number,
    now: Date,
): QuoteVersion => {
    const title = input.title ?? previous?.title;
    const clientName = input.clientName ?? previous?.clientName;
    const summary = input.summary ?? previous?.summary;
    const features = input.features ?? previous?.features;
    if (
        title === undefined ||
        clientName === undefined ||
        summary === undefined ||
        features === undefined
    ) {
        throw new ConflictError(
            "A quote needs a title, a client, a summary and at least one line.",
        );
    }
    return {
        number,
        title,
        clientName,
        clientCompany: input.clientCompany ?? previous?.clientCompany ?? "",
        summary,
        features,
        totalMinor: totalOf(features),
        note: input.note ?? previous?.note ?? "",
        createdAt: now,
    };
};

const versionView = (version: QuoteVersion) => ({
    number: version.number,
    title: version.title,
    clientName: version.clientName,
    clientCompany: version.clientCompany,
    summary: version.summary,
    features: version.features.map((feature) => ({
        name: feature.name,
        amountMinor: feature.amountMinor,
    })),
    totalMinor: version.totalMinor,
    note: version.note,
    createdAt: version.createdAt.toISOString(),
});

const currentVersionOf = (doc: QuoteDoc): QuoteVersion | undefined =>
    doc.versions[doc.versions.length - 1];

/**
 * An agency's quotes to its own clients (R4-06). A quote is a versioned proposal with one lifecycle: draft, sent
 * (waiting), answered by the client, agreed, then active. Sending is the gated action (D4); the private link that
 * lets the client answer is R4-07 and lives on the quote itself.
 */
export class QuoteService {
    constructor(
        private readonly audit: AuditService = auditService,
        private readonly gate: SubscriptionGate = subscriptionGate,
    ) {}

    /** Starts a quote as a draft. Nothing is sent and no link exists until it is sent. */
    public async create(
        agencyId: string,
        input: QuoteInput,
        session: ClientSession,
    ): Promise<string> {
        const now = new Date();
        const version = versionOf(input, undefined, 1, now);
        const [doc] = await QuoteModel.create(
            [{ agencyId: oid(agencyId, "Agency"), status: "draft", versions: [version] }],
            { session },
        );
        await this.audit.record(
            {
                event: "quote.created",
                actorId: agencyId,
                targetType: "quote",
                targetId: doc!._id,
                metadata: { version: 1, totalMinor: version.totalMinor },
            },
            { session },
        );
        return doc!._id.toString();
    }

    /**
     * Edits a quote. A draft is changed in place; a quote already sent takes a new version, which is what the client
     * is then shown, and a fresh private link replaces the old one. An agreed quote is not edited: start another.
     */
    public async update(
        agencyId: string,
        id: string,
        input: QuoteInput,
        session: ClientSession,
    ): Promise<void> {
        const doc = await this.own(agencyId, id, session);
        if (doc.status === "agreement" || doc.status === "active") {
            throw new ConflictError("This quote is agreed. Start a new quote for a change.");
        }
        if (doc.versions.length >= quote_versions_max) {
            throw new ConflictError(
                "This quote has all the versions it can hold. Start a new quote.",
            );
        }
        const now = new Date();
        if (doc.status === "draft") {
            const previous = currentVersionOf(doc);
            const next = versionOf(input, previous, previous?.number ?? 1, now);
            await QuoteModel.updateOne(
                { _id: doc._id },
                { $set: { [`versions.${next.number - 1}`]: next } },
                { session },
            ).exec();
            await this.audit.record(
                {
                    event: "quote.revised",
                    actorId: agencyId,
                    targetType: "quote",
                    targetId: doc._id,
                    metadata: { version: next.number, wasSent: false },
                },
                { session },
            );
            return;
        }
        const previous = currentVersionOf(doc);
        const next = versionOf(input, previous, (previous?.number ?? 1) + 1, now);
        const link = issueToken();
        const expiresAt = new Date(now.getTime() + quote_link_days * day_ms);
        await QuoteModel.updateOne(
            { _id: doc._id, status: doc.status },
            {
                $push: { versions: next },
                $set: {
                    status: "waiting",
                    guestTokenHash: link.tokenHash,
                    guestTokenExpiresAt: expiresAt,
                    guestTokenRevokedAt: null,
                    sentAt: now,
                    reply: null,
                },
            },
            { session },
        ).exec();
        await this.audit.record(
            {
                event: "quote.revised",
                actorId: agencyId,
                targetType: "quote",
                targetId: doc._id,
                metadata: { version: next.number, wasSent: true },
            },
            { session },
        );
    }

    /** Sends the draft, once the gate allows it, and returns the private link (the only time the token is shown). */
    public async send(
        agencyId: string,
        id: string,
        session: ClientSession,
    ): Promise<{ id: string; link: string; expiresAt: string }> {
        const doc = await this.own(agencyId, id, session);
        const decision = await this.gate.canQuote(agencyId);
        if (!decision.allowed) {
            throw new ConflictError(
                decision.reason ?? "This account cannot send quotes right now.",
            );
        }
        if (doc.status !== "draft") {
            throw new ConflictError(
                "Only a draft can be sent; a sent quote is changed by revising it.",
            );
        }
        const version = currentVersionOf(doc);
        if (
            !version ||
            version.features.length === 0 ||
            version.features.length > quote_features_max
        ) {
            throw new ConflictError("A quote needs at least one line before it can be sent.");
        }
        const now = new Date();
        const expiry = new Date(now.getTime() + quote_link_days * day_ms);
        const link = issueToken();
        const res = await QuoteModel.updateOne(
            { _id: doc._id, status: "draft" },
            {
                $set: {
                    status: "waiting",
                    guestTokenHash: link.tokenHash,
                    guestTokenExpiresAt: expiry,
                    guestTokenRevokedAt: null,
                    sentAt: now,
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("That quote changed. Reload and try again.");
        await this.audit.record(
            {
                event: "quote.sent",
                actorId: agencyId,
                targetType: "quote",
                targetId: doc._id,
                metadata: {
                    version: version.number,
                    totalMinor: version.totalMinor,
                    expiresAt: expiry.toISOString(),
                },
            },
            { session },
        );
        return { id: doc._id.toString(), link: link.token, expiresAt: expiry.toISOString() };
    }

    /** The agency records that the agreed scope is the contract: client_replied → agreement. */
    public async accept(agencyId: string, id: string, session: ClientSession): Promise<void> {
        const doc = await this.own(agencyId, id, session);
        const res = await QuoteModel.updateOne(
            { _id: doc._id, status: "client_replied" },
            { $set: { status: "agreement" } },
            { session },
        ).exec();
        if (res.matchedCount === 0) {
            throw new ConflictError("Only a quote the client answered can become the agreement.");
        }
        await this.audit.record(
            {
                event: "quote.accepted",
                actorId: agencyId,
                targetType: "quote",
                targetId: doc._id,
                metadata: {},
            },
            { session },
        );
    }

    /** The agency starts the work on an agreed quote: agreement → active. */
    public async start(agencyId: string, id: string, session: ClientSession): Promise<void> {
        const doc = await this.own(agencyId, id, session);
        const res = await QuoteModel.updateOne(
            { _id: doc._id, status: "agreement" },
            { $set: { status: "active" } },
            { session },
        ).exec();
        if (res.matchedCount === 0) throw new ConflictError("Only an agreed quote can be started.");
        await this.audit.record(
            {
                event: "quote.started",
                actorId: agencyId,
                targetType: "quote",
                targetId: doc._id,
                metadata: {},
            },
            { session },
        );
    }

    /** Kills the private link without changing the quote: the client can no longer read or answer it. */
    public async revokeLink(agencyId: string, id: string, session: ClientSession): Promise<void> {
        const doc = await this.own(agencyId, id, session);
        if (doc.guestTokenHash === null) {
            throw new ConflictError("This quote has no live link.");
        }
        await QuoteModel.updateOne(
            { _id: doc._id },
            {
                $set: {
                    guestTokenHash: null,
                    guestTokenRevokedAt: new Date(),
                    guestTokenExpiresAt: null,
                },
            },
            { session },
        ).exec();
        await this.audit.record(
            {
                event: "quote.link_revoked",
                actorId: agencyId,
                targetType: "quote",
                targetId: doc._id,
                metadata: {},
            },
            { session },
        );
    }

    /** One quote, as its agency sees it. */
    public async view(agencyId: string, id: string) {
        const doc = await this.own(agencyId, id);
        return this.shape(doc);
    }

    /** The agency's quotes, newest first, a page at a time. */
    public async list(agencyId: string, query: { limit: number; cursor?: string }) {
        const resume = query.cursor
            ? (() => {
                  const c = decodeCursor(query.cursor ?? "", ["at", "id"] as const);
                  return seekCondition({
                      field: "createdAt",
                      direction: "desc",
                      value: new Date(String(c.at)),
                      id: new Types.ObjectId(String(c.id)),
                  });
              })()
            : {};
        const rows = await QuoteModel.find({
            $and: [{ agencyId: oid(agencyId, "Agency") }, ...(query.cursor ? [resume] : [])],
        })
            .sort({ createdAt: -1, _id: -1 })
            .limit(query.limit + 1)
            .lean()
            .exec();
        const page = rows.slice(0, query.limit);
        const last = page[page.length - 1];
        const next =
            rows.length > query.limit && last
                ? encodeCursor({ at: last.createdAt.toISOString(), id: last._id.toString() })
                : null;
        return { quotes: page.map((row) => this.shape(row)), next };
    }

    /**
     * The quote behind a private link, for the guest who holds it. A revoked, expired or unknown token is the same
     * 404, so a guess learns nothing; the answer is only the current version and the agency's display name.
     */
    public async byToken(token: string) {
        const doc = await QuoteModel.findOne({ guestTokenHash: hashToken(token) })
            .lean()
            .exec();
        if (!doc) throw new NotFoundError("That link does not work or has expired.");
        // A link works only while the token is the current one, unrevoked and unexpired.
        const expiresAt = doc.guestTokenExpiresAt?.getTime() ?? 0;
        if (doc.guestTokenRevokedAt !== null || expiresAt <= Date.now()) {
            throw new NotFoundError("That link does not work or has expired.");
        }
        const version = currentVersionOf(doc);
        if (!version) throw new NotFoundError("That link does not work.");
        const names = await loadNames([], [doc.agencyId]);
        return {
            title: version.title,
            clientName: version.clientName,
            clientCompany: version.clientCompany,
            summary: version.summary,
            features: version.features.map((feature) => ({
                name: feature.name,
                amountMinor: feature.amountMinor,
            })),
            totalMinor: version.totalMinor,
            note: version.note,
            version: version.number,
            status: doc.status,
            expiresAt: new Date(expiresAt).toISOString(),
            agency: names.agency(doc.agencyId),
        };
    }

    /** The guest confirms the scope or asks for a change. One answer per send; a revision asks again. */
    public async answer(
        token: string,
        choice: "confirm" | "change",
        text: string,
        session: ClientSession,
    ): Promise<void> {
        const doc = await QuoteModel.findOne({ guestTokenHash: hashToken(token) })
            .session(session)
            .exec();
        if (!doc) throw new NotFoundError("That link does not work or has expired.");
        const expiresAt = doc.guestTokenExpiresAt?.getTime() ?? 0;
        if (doc.guestTokenRevokedAt !== null || expiresAt <= Date.now()) {
            throw new NotFoundError("That link does not work or has expired.");
        }
        if (doc.status !== "waiting") {
            throw new ConflictError("This quote has already been answered.");
        }
        const version = currentVersionOf(doc);
        const res = await QuoteModel.updateOne(
            { _id: doc._id, status: "waiting" },
            {
                $set: {
                    status: "client_replied",
                    reply: { choice, text, at: new Date() },
                },
            },
            { session },
        ).exec();
        if (res.matchedCount === 0)
            throw new ConflictError("This quote has already been answered.");
        await this.audit.record(
            {
                event: "quote.answered",
                targetType: "quote",
                targetId: doc._id,
                metadata: { choice, version: version?.number ?? 0 },
            },
            { session },
        );
    }

    /** The agency's own quote, or nothing: a stranger learns that it does not exist (J-12). */
    private async own(agencyId: string, id: string, session?: ClientSession): Promise<QuoteDoc> {
        const doc = await QuoteModel.findOne({ _id: oid(id), agencyId: oid(agencyId, "Agency") })
            .session(session ?? null)
            .lean()
            .exec();
        if (!doc) throw new NotFoundError("That quote does not exist.");
        return doc;
    }

    private shape(doc: QuoteDoc) {
        const version = currentVersionOf(doc);
        const live =
            doc.guestTokenHash !== null &&
            doc.guestTokenRevokedAt === null &&
            doc.guestTokenExpiresAt !== null &&
            doc.guestTokenExpiresAt.getTime() > Date.now();
        return {
            id: doc._id.toString(),
            status: doc.status,
            versions: doc.versions.map(versionView),
            currentVersion: version?.number ?? 0,
            sentAt: doc.sentAt?.toISOString() ?? null,
            reply: doc.reply
                ? { choice: doc.reply.choice, text: doc.reply.text, at: doc.reply.at.toISOString() }
                : null,
            link: {
                live,
                expiresAt: doc.guestTokenExpiresAt?.toISOString() ?? null,
                revokedAt: doc.guestTokenRevokedAt?.toISOString() ?? null,
            },
            createdAt: doc.createdAt.toISOString(),
        };
    }
}

export const quoteService = new QuoteService();
