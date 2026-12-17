import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { ConflictError, NotFoundError } from "@shared/errors/app.error.js";
import { renderPdf } from "@shared/pdf/chromium.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { MilestoneModel } from "@modules/delivery/models/milestone.model.js";
import { ScopePackModel } from "@modules/scope/models/scope-pack.model.js";
import { BriefModel } from "@modules/brief/models/brief.model.js";
import { EstimateSnapshotModel } from "@modules/estimate/models/estimate-snapshot.model.js";
import { AgreementModel } from "@modules/delivery/models/agreement.model.js";
import { loadNames } from "@modules/delivery/services/names.js";
import { estimateHtml, scopePackHtml, srsHtml } from "@modules/documents/documents.html.js";

/** The documents a project can produce (R5-05, D9). */
export const document_kinds = ["scope-pack", "srs", "estimate"] as const;
export type DocumentKind = (typeof document_kinds)[number];

const oid = (value: string, what = "That project"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

const slug = (value: string): string =>
    value
        .toLowerCase()
        .replace(/[^a-z0-9]+/g, "-")
        .replace(/^-|-$/g, "")
        .slice(0, 40) || "project";

/**
 * The documents a project generates as PDFs (R5-05, D9, N-PDF-01).
 *
 * Every document is built from stored records — the locked Scope Pack, the accepted plan, the agreement version, the
 * issued estimate snapshot — so a document can always be traced back to what the two sides actually agreed. The
 * renderer is Chromium via `puppeteer-core`; with no browser configured the answer is a 503 and never an empty file.
 */
export class DocumentsService {
    constructor(private readonly audit: AuditService = auditService) {}

    /** Renders one document for a caller who is a party to the project. */
    public async render(
        userId: string,
        projectId: string,
        kind: DocumentKind,
        session?: ClientSession,
    ): Promise<{ filename: string; contentType: string; base64: string }> {
        const project = await ProjectModel.findById(oid(projectId))
            .session(session ?? null)
            .lean()
            .exec();
        const clientSide = project?.clientId.toString() === userId;
        const agencySide = project?.agencyId?.toString() === userId;
        if (!project || (!clientSide && !agencySide)) {
            throw new NotFoundError("That project does not exist.");
        }
        const { html, name } = await this.build(project, kind, session);
        const pdf = await renderPdf(html);
        await this.audit.record(
            {
                event: "document.rendered",
                actorId: userId,
                targetType: "document",
                targetId: project._id,
                metadata: { kind, bytes: pdf.byteLength },
            },
            { session },
        );
        return {
            filename: `${slug(name)}-${kind}.pdf`,
            contentType: "application/pdf",
            base64: pdf.toString("base64"),
        };
    }

    /**
     * The same documents for a brief, before any project exists — what the review queue prints while it reviews
     * (N-PDF-01). Only the Scope Pack and the estimate make sense without a project.
     */
    public async renderBrief(
        briefId: string,
        kind: DocumentKind,
        session?: ClientSession,
    ): Promise<{ filename: string; contentType: string; base64: string }> {
        if (kind === "srs") {
            throw new ConflictError(
                "A requirements document belongs to a project; a brief has its Scope Pack and estimate.",
            );
        }
        const brief = await BriefModel.findById(oid(briefId, "Brief"))
            .select({ language: 1, version: 1 })
            .session(session ?? null)
            .lean()
            .exec();
        if (!brief) throw new NotFoundError("That brief does not exist.");
        const title = `Brief ${String(briefId).slice(-6)}`;
        let html: string;
        if (kind === "scope-pack") {
            const pack = await ScopePackModel.findOne({ briefId: brief._id })
                .sort({ number: -1 })
                .session(session ?? null)
                .lean()
                .exec();
            if (!pack) throw new NotFoundError("That brief has no locked Scope Pack.");
            html = scopePackHtml({ pack, project: title, briefLanguage: brief.language });
        } else {
            const snapshot = await EstimateSnapshotModel.findOne({ briefId: brief._id })
                .sort({ number: -1 })
                .session(session ?? null)
                .lean()
                .exec();
            if (!snapshot) throw new NotFoundError("That brief has no estimate snapshot.");
            html = estimateHtml({ snapshot, project: title });
        }
        const pdf = await renderPdf(html);
        return {
            filename: `${slug(title)}-${kind}.pdf`,
            contentType: "application/pdf",
            base64: pdf.toString("base64"),
        };
    }

    /** Builds the document's HTML without rendering it, which is what the tests can check. */
    public async build(
        project: {
            _id: Types.ObjectId;
            title: string;
            clientId: Types.ObjectId;
            agencyId: Types.ObjectId | null;
            scope: string[];
            briefId: Types.ObjectId | null;
            scopePackNumber: number | null;
        },
        kind: DocumentKind,
        session?: ClientSession,
    ): Promise<{ html: string; name: string }> {
        const sx = session ?? null;
        if (kind === "scope-pack") {
            if (!project.briefId) {
                throw new ConflictError(
                    "This project was written by hand, so it has no Scope Pack to print.",
                );
            }
            const pack = await ScopePackModel.findOne({
                briefId: project.briefId,
                ...(project.scopePackNumber === null ? {} : { number: project.scopePackNumber }),
            })
                .sort({ number: -1 })
                .session(sx)
                .lean()
                .exec();
            if (!pack) throw new NotFoundError("This project has no locked Scope Pack.");
            const brief = await BriefModel.findById(project.briefId)
                .select({ language: 1 })
                .session(sx)
                .lean()
                .exec();
            return {
                html: scopePackHtml({
                    pack,
                    project: project.title,
                    briefLanguage: brief?.language ?? "en",
                }),
                name: project.title,
            };
        }
        if (kind === "estimate") {
            if (!project.briefId) {
                throw new ConflictError(
                    "This project was written by hand, so it has no estimate to print.",
                );
            }
            const snapshot = await EstimateSnapshotModel.findOne({ briefId: project.briefId })
                .sort({ number: -1 })
                .session(sx)
                .lean()
                .exec();
            if (!snapshot) throw new NotFoundError("This project has no estimate snapshot.");
            return {
                html: estimateHtml({ snapshot, project: project.title }),
                name: project.title,
            };
        }
        const [milestones, agreement, names] = await Promise.all([
            MilestoneModel.find({ projectId: project._id })
                .sort({ number: 1 })
                .session(sx)
                .lean()
                .exec(),
            AgreementModel.findOne({ projectId: project._id })
                .sort({ version: -1 })
                .select({ version: 1, checksum: 1 })
                .session(sx)
                .lean()
                .exec(),
            loadNames([project.clientId], [project.agencyId], session),
        ]);
        return {
            html: srsHtml({
                project: project.title,
                client: names.user(project.clientId),
                agency: project.agencyId ? names.agency(project.agencyId) : "Not chosen yet",
                scope: project.scope,
                milestones: milestones.map((milestone) => ({
                    number: milestone.number,
                    scope: milestone.scope,
                    amountMinor: milestone.amountMinor,
                    dueWeek: milestone.dueWeek ?? null,
                    state: milestone.state,
                })),
                totalMinor: milestones.reduce((sum, milestone) => sum + milestone.amountMinor, 0),
                agreementVersion: agreement?.version ?? null,
                checksum: agreement?.checksum ?? null,
            }),
            name: project.title,
        };
    }
}

export const documentsService = new DocumentsService();
