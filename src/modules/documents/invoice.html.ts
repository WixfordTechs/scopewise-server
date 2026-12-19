import { escapeHtml, money, page } from "@modules/documents/documents.html.js";

export interface InvoiceHtmlInput {
    readonly number: string;
    readonly kind: "invoice" | "credit_note";
    readonly billedTo: string;
    readonly purpose: string;
    readonly amountMinor: number;
    readonly netMinor: number;
    readonly vatMinor: number;
    readonly vatRateBps: number;
    readonly vatLabel: string;
    readonly issuer: string;
    readonly issuerBin: string;
    readonly retentionYears: number;
    readonly issuedAt: string;
}

/** VAT-inclusive invoice / credit note PDF HTML (N-PDF-01, N-FIN-05). Text is demo config until replaced. */
export const invoiceHtml = (input: InvoiceHtmlInput): string => {
    const title = input.kind === "credit_note" ? "Credit note" : "Invoice";
    const date = input.issuedAt.slice(0, 10);
    return page(
        `${title} ${input.number}`,
        `<h1>${title} · ${escapeHtml(input.number)}</h1>
    <p class="muted">Issued ${escapeHtml(date)} · ${escapeHtml(input.issuer)} · BIN ${escapeHtml(input.issuerBin)}</p>
    <h2>Billed to</h2>
    <p>${escapeHtml(input.billedTo)}</p>
    <h2>For</h2>
    <p>${escapeHtml(input.purpose)}</p>
    <h2>Amount</h2>
    <table>
      <thead><tr><th>Description</th><th>Net</th><th>${escapeHtml(input.vatLabel)}</th><th>Total</th></tr></thead>
      <tbody><tr>
        <td>${escapeHtml(input.purpose)}</td>
        <td>${money(input.netMinor)}</td>
        <td>${money(input.vatMinor)}</td>
        <td><b>${money(input.amountMinor)}</b></td>
      </tr></tbody>
    </table>
    <p class="muted">All amounts are in BDT and VAT-inclusive (${(input.vatRateBps / 100).toFixed(2)}% VAT included). This document is retained for ${input.retentionYears} years. Tax and issuer values are DEMO placeholders until the accountant supplies the real values.</p>
    <h3>বাংলা সারসংক্ষেপ</h3>
    <p>এই ${title === "Credit note" ? "ক্রেডিট নোট" : "ইনভয়েস"}-এ দেখানো সব অঙ্ক BDT-তে এবং VAT-সহ। ইস্যুয়ার, BIN ও VAT-এর মান DEMO প্লেসহোল্ডার; হিসাবরক্ষক আসল মান দেওয়ার আগ পর্যন্ত এটি ব্যবহার করা হচ্ছে।</p>`,
    );
};
