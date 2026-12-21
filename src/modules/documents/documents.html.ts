import { toMajorString } from "@shared/money/money.js";
import { isSupportedCurrency } from "@shared/money/currency.js";
import type { EstimateSnapshotDoc } from "@modules/estimate/models/estimate-snapshot.model.js";
import type { ScopePackDoc } from "@modules/scope/models/scope-pack.model.js";

/** Money is stored in minor units; the shared helper prints exact major units, never a float. */
export const money = (minor: number, currency = "BDT"): string => {
    const supported = isSupportedCurrency(currency) ? currency : "BDT";
    return `${toMajorString({ amount_minor: minor, currency: supported })} ${currency}`;
};

/** One page's shell. `lang="bn"` is declared because the Bengali text is shaped, not just copied (M9-T17). */
export const page = (title: string, body: string): string => `<!doctype html>
<html lang="bn">
<head>
<meta charset="utf-8">
<title>${escapeHtml(title)}</title>
<style>
  /* ScopeWise Bengali is bundled into the repository and embedded by the PDF renderer as a data-URL @font-face;
     the rest of the stack is only a fallback for non-browser previews. */
  body { font-family: "ScopeWise Bengali", "Noto Sans Bengali", "Kalpurush", "Nirmala UI", Arial, sans-serif; color: #1a1a1a; font-size: 11pt; line-height: 1.5; }
  h1 { font-size: 18pt; margin: 0 0 4pt; break-after: avoid; page-break-after: avoid; }
  h2 { font-size: 13pt; margin: 18pt 0 6pt; border-bottom: 1px solid #ddd; padding-bottom: 3pt; break-after: avoid; page-break-after: avoid; }
  h3 { font-size: 11.5pt; margin: 12pt 0 4pt; break-after: avoid; page-break-after: avoid; }
  p, li, td, th { font-size: 10.5pt; }
  table { width: 100%; border-collapse: collapse; margin: 6pt 0; }
  th, td { border: 1px solid #ddd; padding: 4pt 6pt; text-align: left; vertical-align: top; }
  tr { break-inside: avoid; page-break-inside: avoid; }
  th { background: #f4f4f4; }
  .muted { color: #666; }
  .total { font-weight: bold; }
  footer { margin-top: 24pt; color: #666; font-size: 9pt; border-top: 1px solid #ddd; padding-top: 4pt; }
</style>
</head>
<body>
${body}
<footer>ScopeWise · generated ${new Date().toISOString().slice(0, 10)} · every figure is the stored record, not a fresh calculation.</footer>
</body>
</html>`;

export const escapeHtml = (value: string): string =>
    value
        .replaceAll("&", "&amp;")
        .replaceAll("<", "&lt;")
        .replaceAll(">", "&gt;")
        .replaceAll('"', "&quot;");

/** The scope pack a project was published from: the answers, the items, the MVP set and the open questions. */
export const scopePackHtml = (input: {
    readonly pack: ScopePackDoc;
    readonly project: string;
    readonly briefLanguage: string;
}): string => {
    const { pack } = input;
    const rows = pack.items
        .map(
            (item) => `<tr>
        <td>${escapeHtml(item.name)}</td>
        <td>${escapeHtml(item.status)}</td>
        <td>${item.mvp ? "MVP" : "—"}</td>
        <td>${escapeHtml(item.note ?? "")}</td>
      </tr>`,
        )
        .join("\n");
    const questions = pack.openQuestions
        .map((question) => `<li>${escapeHtml(question.text)}</li>`)
        .join("\n");
    return page(
        `Scope Pack v${pack.number} — ${input.project}`,
        `<h1>Scope Pack · version ${String(pack.number).padStart(2, "0")}</h1>
    <p class="muted">Project: ${escapeHtml(input.project)} · brief language: ${escapeHtml(input.briefLanguage)} · locked ${pack.lockedAt.toISOString().slice(0, 10)}</p>
    <p>Checksum <code>${escapeHtml(pack.checksum)}</code> — the same bytes the customer confirmed.</p>
    <h2>What is included</h2>
    <table><thead><tr><th>Item</th><th>Status</th><th>Priority</th><th>Note</th></tr></thead>
    <tbody>${rows || '<tr><td colspan="4">No items.</td></tr>'}</tbody></table>
    <h2>Open questions</h2>
    ${questions ? `<ul>${questions}</ul>` : "<p>None.</p>"}
    <h3>বাংলা নির্দেশিকা</h3>
    <p>এই স্কোপ প্যাকটি ক্লায়েন্টের অনুমোদিত স্কোপের সংরক্ষিত রেকর্ড। এর বিষয়বস্তু পরে বদলায় না; পরবর্তী পরিবর্তন নতুন সংস্করণ তৈরি করে।</p>`,
    );
};

/** The software requirements document both parties work from: agreed scope, milestones, price and delivery rules. */
export const srsHtml = (input: {
    readonly project: string;
    readonly client: string;
    readonly agency: string;
    readonly scope: readonly string[];
    readonly milestones: readonly {
        number: number;
        scope: string;
        amountMinor: number;
        dueWeek: number | null;
        state: string;
    }[];
    readonly totalMinor: number;
    readonly agreementVersion: number | null;
    readonly checksum: string | null;
}): string => {
    const milestones = input.milestones
        .map(
            (milestone) => `<tr>
        <td>${milestone.number}</td>
        <td>${escapeHtml(milestone.scope)}</td>
        <td>${money(milestone.amountMinor)}</td>
        <td>${milestone.dueWeek === null ? "—" : `week ${milestone.dueWeek}`}</td>
        <td>${escapeHtml(milestone.state)}</td>
      </tr>`,
        )
        .join("\n");
    const scope = input.scope.map((line) => `<li>${escapeHtml(line)}</li>`).join("\n");
    return page(
        `Requirements — ${input.project}`,
        `<h1>Software requirements</h1>
    <p class="muted">${escapeHtml(input.project)} · client ${escapeHtml(input.client)} · agency ${escapeHtml(input.agency)}</p>
    <h2>Agreed scope</h2>
    ${scope ? `<ul>${scope}</ul>` : "<p>See the milestone scopes below.</p>"}
    <h2>Milestones and price</h2>
    <table><thead><tr><th>#</th><th>Scope</th><th>Amount</th><th>Due</th><th>State</th></tr></thead>
    <tbody>${milestones || '<tr><td colspan="5">No milestones agreed yet.</td></tr>'}</tbody></table>
    <p class="total">Total: ${money(input.totalMinor)}</p>
    <p class="muted">${
        input.agreementVersion === null
            ? "No agreement version exists for this project yet."
            : `Agreement version ${input.agreementVersion}${input.checksum === null ? "" : ` · checksum <code>${escapeHtml(input.checksum)}</code>`}`
    }</p>
    <h2>Delivery rules</h2>
    <ul>
      <li>Two revisions per milestone in its whole life; a third request needs a priced change request.</li>
      <li>Fourteen days of silence after a submission approves that milestone automatically, with reminders on day 7 and day 13.</li>
      <li>A due week is a plan, not a deadline: no date passing approves, cancels or releases anything.</li>
      <li>Either party may cancel; a running milestone whose money is held goes to ScopeWise to decide.</li>
    </ul>
    <h3>বাংলা সারসংক্ষেপ</h3>
    <p>এই নথিতে প্রকল্পের সম্মত পরিধি, মাইলফলক ও মূল্য রয়েছে। প্রতিটি মাইলফলকের জন্য দুইবার পরিবর্তন চাওয়া যায়; এরপর আলাদা চেঞ্জ রিকোয়েস্ট প্রয়োজন।</p>`,
    );
};

/** An issued estimate snapshot: the range, the confidence and what it was pinned to. */
export const estimateHtml = (input: {
    readonly snapshot: EstimateSnapshotDoc;
    readonly project: string;
}): string => {
    const { snapshot } = input;
    const roles = snapshot.roles
        .map(
            (role) =>
                `<tr><td>${escapeHtml(role.name)}</td><td>${role.hours.toFixed(1)} h</td></tr>`,
        )
        .join("\n");
    const price = snapshot.price
        ? `<p class="total">Indicative range: ${money(snapshot.price.low.totalMinor, snapshot.price.currency)} – ${money(snapshot.price.high.totalMinor, snapshot.price.currency)}</p>`
        : `<p class="muted">No price is shown: ${escapeHtml(snapshot.priceBlocked?.reason ?? "the estimate is not ready for a number.")}</p>`;
    return page(
        `Estimate #${snapshot.number} — ${input.project}`,
        `<h1>Indicative estimate · #${snapshot.number}</h1>
    <p class="muted">${escapeHtml(input.project)} · issued ${snapshot.issuedAt.toISOString().slice(0, 10)} · valid ${snapshot.validityDays} days</p>
    <p>Indicative, not a binding quotation. The platform never sets hours or a price; the range is the stored snapshot.</p>
    ${price}
    <h2>Effort</h2>
    <table><thead><tr><th>Range</th><th>Low</th><th>Expected</th><th>High</th></tr></thead>
    <tbody>
      <tr><td>Full scope</td><td>${snapshot.full.lowHours.toFixed(1)} h</td><td>${snapshot.full.expectedHours.toFixed(1)} h</td><td>${snapshot.full.highHours.toFixed(1)} h</td></tr>
      <tr><td>MVP only</td><td>${snapshot.mvp.lowHours.toFixed(1)} h</td><td>${snapshot.mvp.expectedHours.toFixed(1)} h</td><td>${snapshot.mvp.highHours.toFixed(1)} h</td></tr>
    </tbody></table>
    <h2>By role</h2>
    <table><thead><tr><th>Role</th><th>Hours</th></tr></thead><tbody>${roles || "<tr><td>—</td><td>0 h</td></tr>"}</tbody></table>
    <h2>Confidence</h2>
    <p>${escapeHtml(snapshot.confidence.level)} (${snapshot.confidence.score}/100). ${escapeHtml(snapshot.confidence.reason)}</p>
    <p class="muted">Pinned to Scope Pack v${snapshot.scopePackNumber}, library v${snapshot.libraryVersion}${snapshot.rateCardVersion === null ? "" : `, rate card v${snapshot.rateCardVersion}`}.</p>
    <h3>বাংলা সারসংক্ষেপ</h3>
    <p>এটি একটি নির্দেশক অনুমান, কোনো বাধ্যতামূলক উদ্ধৃতি নয়। ঘণ্টা ও মূল্য সিস্টেম নিজে ঠিক করে না; সংরক্ষিত হিসাবই এখানে দেখানো হয়েছে।</p>`,
    );
};
