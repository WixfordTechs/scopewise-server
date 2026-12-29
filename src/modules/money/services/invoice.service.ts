import { Types, type ClientSession } from "mongoose";
import { auditService, type AuditService } from "@shared/audit/audit.service.js";
import { NotFoundError } from "@shared/errors/app.error.js";
import { renderPdf } from "@shared/pdf/chromium.js";
import { loadNames } from "@modules/delivery/services/names.js";
import { ProjectModel } from "@modules/marketplace/models/project.model.js";
import { InvoiceModel, type InvoiceDoc } from "@modules/money/models/invoice.model.js";
import { InvoiceSequenceModel } from "@modules/money/models/invoice-sequence.model.js";
import { roundHalfUp } from "@modules/money/services/ledger.service.js";
import { demo_invoice } from "@modules/money/demo-finance.constants.js";
import { invoiceHtml } from "@modules/documents/invoice.html.js";

const oid = (value: string, what = "Invoice"): Types.ObjectId => {
    if (!Types.ObjectId.isValid(value)) throw new NotFoundError(`${what} does not exist.`);
    return new Types.ObjectId(value);
};

export interface InvoiceView {
    readonly id: string;
    readonly number: string;
    readonly kind: "invoice" | "credit_note";
    readonly projectId: string;
    readonly fundId: string | null;
    readonly invoiceId: string | null;
    readonly milestoneNumber: number | null;
    readonly billedTo: string;
    readonly purpose: string;
    readonly amountMinor: number;
    readonly netMinor: number;
    readonly vatMinor: number;
    readonly vatRateBps: number;
    readonly vatLabel: string;
    readonly issuer: string;
    readonly issuerBin: string;
    readonly status: "paid" | "credited";
    readonly issuedAt: string;
}

const toView = (row: InvoiceDoc): InvoiceView => ({
    id: row._id.toString(),
    number: row.number,
    kind: row.kind,
    projectId: row.projectId.toString(),
    fundId: row.fundId?.toString() ?? null,
    invoiceId: row.invoiceId?.toString() ?? null,
    milestoneNumber: row.milestoneNumber,
    billedTo: row.billedToName,
    purpose: row.purpose,
    amountMinor: row.amountMinor,
    netMinor: row.netMinor,
    vatMinor: row.vatMinor,
    vatRateBps: row.vatRateBps,
    vatLabel: row.vatLabel,
    issuer: row.issuer,
    issuerBin: row.issuerBin,
    status: row.status,
    issuedAt: row.issuedAt.toISOString(),
});

const splitVat = (
    totalMinor: number,
    vatRateBps: number,
): { netMinor: number; vatMinor: number } => {
    const netMinor = roundHalfUp(totalMinor * 10_000, 10_000 + vatRateBps);
    return { netMinor, vatMinor: totalMinor - netMinor };
};

const projectShort = (projectId: Types.ObjectId): string =>
    projectId.toString().slice(-6).toUpperCase();

/**
 * Invoices and credit notes (M14-T13, N-FIN-05, N-FIN-07).
 *
 * V4: invoice numbers are `INV-<project>-<n>`; V5: credit notes have their own `CN-<project>-<n>` sequence. Each
 * sequence increments inside the caller's transaction, so a rollback leaves no gap and a commit is the only way a
 * number exists. Amounts are BDT minor units and VAT-inclusive; the issuer/BIN/VAT/retention snapshot is copied from
 * the DEMO config now and replaced by accountant values later.
 */
export class InvoiceService {
    constructor(private readonly audit: AuditService = auditService) {}

    private async nextNumber(
        prefix: "INV" | "CN",
        sequenceKey: string,
        projectId: Types.ObjectId,
        session: ClientSession,
    ): Promise<string> {
        const counter = await InvoiceSequenceModel.findOneAndUpdate(
            { _id: sequenceKey },
            { $inc: { seq: 1 } },
            { upsert: true, returnDocument: "after", session },
        )
            .lean()
            .exec();
        const seq = counter?.seq ?? 1;
        return `${prefix}-${projectShort(projectId)}-${String(seq).padStart(2, "0")}`;
    }

    /** Called inside `recordFunding`'s transaction, after the ledger posting, so funding and invoice commit together. */
    public async issueMilestoneInvoice(
        input: {
            readonly projectId: Types.ObjectId;
            readonly fundId: Types.ObjectId;
            readonly clientId: Types.ObjectId;
            readonly milestoneNumber: number;
            readonly title: string;
            readonly amountMinor: number;
        },
        session: ClientSession,
    ): Promise<InvoiceDoc> {
        const sourceKey = `fund:${input.fundId.toString()}:invoice`;
        const existing = await InvoiceModel.findOne({ sourceKey }).session(session).exec();
        if (existing) return existing;
        const names = await loadNames([input.clientId], [], session);
        const billedToName = names.user(input.clientId);
        const { netMinor, vatMinor } = splitVat(input.amountMinor, demo_invoice.vatRateBps);
        const number = await this.nextNumber(
            "INV",
            `invoice:${input.projectId.toString()}`,
            input.projectId,
            session,
        );
        const [doc] = await InvoiceModel.create(
            [
                {
                    number,
                    kind: "invoice",
                    sourceKey,
                    projectId: input.projectId,
                    fundId: input.fundId,
                    invoiceId: null,
                    milestoneNumber: input.milestoneNumber,
                    billedTo: input.clientId,
                    billedToName,
                    purpose: `M${input.milestoneNumber} · ${input.title}`,
                    currency: "BDT",
                    amountMinor: input.amountMinor,
                    netMinor,
                    vatMinor,
                    vatRateBps: demo_invoice.vatRateBps,
                    vatLabel: demo_invoice.vatLabel,
                    issuer: demo_invoice.issuer,
                    issuerBin: demo_invoice.bin,
                    retentionYears: demo_invoice.retentionYears,
                    status: "paid",
                    issuedAt: new Date(),
                },
            ],
            { session },
        );
        if (!doc) throw new Error("The invoice could not be created.");
        await this.audit.record(
            {
                event: "money.invoice_issued",
                targetType: "invoice",
                targetId: doc._id,
                metadata: {
                    number: doc.number,
                    fundId: input.fundId.toString(),
                    amountMinor: doc.amountMinor,
                },
            },
            { session },
        );
        return doc;
    }

    /** Called inside the settlement transaction when a refund creates a credit note against the funded invoice. */
    public async issueCreditNoteForRefund(
        input: {
            readonly fundId: Types.ObjectId;
            readonly refundId: Types.ObjectId;
            readonly amountMinor: number;
        },
        session: ClientSession,
    ): Promise<InvoiceDoc | null> {
        const sourceKey = `refund:${input.refundId.toString()}:credit_note`;
        const existing = await InvoiceModel.findOne({ sourceKey }).session(session).exec();
        if (existing) return existing;
        const original = await InvoiceModel.findOne({
            sourceKey: `fund:${input.fundId.toString()}:invoice`,
        })
            .session(session)
            .exec();
        if (!original) return null;
        const { netMinor, vatMinor } = splitVat(input.amountMinor, original.vatRateBps);
        const number = await this.nextNumber(
            "CN",
            `credit_note:${original.projectId.toString()}`,
            original.projectId,
            session,
        );
        const [doc] = await InvoiceModel.create(
            [
                {
                    number,
                    kind: "credit_note",
                    sourceKey,
                    projectId: original.projectId,
                    fundId: input.fundId,
                    invoiceId: original._id,
                    milestoneNumber: original.milestoneNumber,
                    billedTo: original.billedTo,
                    billedToName: original.billedToName,
                    purpose: `Credit note · ${original.purpose}`,
                    currency: "BDT",
                    amountMinor: input.amountMinor,
                    netMinor,
                    vatMinor,
                    vatRateBps: original.vatRateBps,
                    vatLabel: original.vatLabel,
                    issuer: original.issuer,
                    issuerBin: original.issuerBin,
                    retentionYears: original.retentionYears,
                    status: "credited",
                    issuedAt: new Date(),
                },
            ],
            { session },
        );
        if (!doc) throw new Error("The credit note could not be created.");
        await this.audit.record(
            {
                event: "money.credit_note_issued",
                targetType: "invoice",
                targetId: doc._id,
                metadata: {
                    number: doc.number,
                    invoiceId: original._id.toString(),
                    amountMinor: doc.amountMinor,
                },
            },
            { session },
        );
        return doc;
    }

    /** Staff payments table: newest documents first, bounded to a safe page. */
    public async staffList(limit = 100): Promise<InvoiceView[]> {
        const rows = await InvoiceModel.find()
            .sort({ issuedAt: -1, _id: -1 })
            .limit(limit)
            .lean()
            .exec();
        return rows.map((row) => toView(row as unknown as InvoiceDoc));
    }

    private async projectForParty(userId: string, projectId: string) {
        const project = await ProjectModel.findById(oid(projectId, "Project")).lean().exec();
        if (
            !project ||
            (project.clientId.toString() !== userId && project.agencyId?.toString() !== userId)
        ) {
            throw new NotFoundError("That project does not exist.");
        }
        return project;
    }

    public async listForProject(userId: string, projectId: string): Promise<InvoiceView[]> {
        const project = await this.projectForParty(userId, projectId);
        const rows = await InvoiceModel.find({ projectId: project._id })
            .sort({ issuedAt: -1, _id: -1 })
            .lean()
            .exec();
        return rows.map((row) => toView(row as unknown as InvoiceDoc));
    }

    public async renderDocument(
        userId: string,
        invoiceId: string,
        session?: ClientSession,
    ): Promise<{ filename: string; contentType: string; base64: string }> {
        const row = await InvoiceModel.findById(oid(invoiceId))
            .session(session ?? null)
            .exec();
        if (!row) throw new NotFoundError("That invoice does not exist.");
        await this.projectForParty(userId, row.projectId.toString());
        const html = invoiceHtml({
            number: row.number,
            kind: row.kind,
            billedTo: row.billedToName,
            purpose: row.purpose,
            amountMinor: row.amountMinor,
            netMinor: row.netMinor,
            vatMinor: row.vatMinor,
            vatRateBps: row.vatRateBps,
            vatLabel: row.vatLabel,
            issuer: row.issuer,
            issuerBin: row.issuerBin,
            retentionYears: row.retentionYears,
            issuedAt: row.issuedAt.toISOString(),
        });
        const pdf = await renderPdf(html);
        await this.audit.record(
            {
                event: "document.rendered",
                actorId: userId,
                targetType: "invoice",
                targetId: row._id,
                metadata: { kind: row.kind, bytes: pdf.byteLength },
            },
            { session },
        );
        return {
            filename: `${row.number.toLowerCase()}.pdf`,
            contentType: "application/pdf",
            base64: pdf.toString("base64"),
        };
    }
}

export const invoiceService = new InvoiceService();
