// Customer quotes (QUOTES-V1). Shared by the Quotes list and the quote editor.
//
// The math is the Fab Quote Builder's:
//   COGS      = sum of the material lines (qty x unit cost)
//   markup    = COGS x markup %
//   labor     = labor rate x hours (labor is NOT part of COGS and is NOT marked up)
//   total     = COGS + markup + labor
//
// The customer copy never shows cost or markup: either one lump-sum total, or
// "Materials and components" and "Fabrication labor" as two lines that add up
// exactly to the total.

export type QuoteStatus = "draft" | "sent" | "won" | "lost";

export const QUOTE_STATUSES: { value: QuoteStatus; label: string; color: string }[] = [
  { value: "draft", label: "Draft", color: "bg-gray-100 text-gray-800" },
  { value: "sent", label: "Sent", color: "bg-blue-100 text-blue-800" },
  { value: "won", label: "Won", color: "bg-green-100 text-green-800" },
  { value: "lost", label: "Lost", color: "bg-red-100 text-red-700" },
];

export const DEFAULT_TERMS = "50% deposit to start. Balance due on completion.";

// One material line as the form holds it (strings, so half-typed numbers work).
export type QuoteItem = { description: string; qty: string; unitCost: string };

// One material line as the database stores it (inside quotes.items).
export type QuoteItemRow = { description: string; qty: number | null; unit_cost: number };

export type PriceStyle = "lump" | "items";

export type QuoteForm = {
  quoteNumber: string;
  quoteDate: string; // YYYY-MM-DD
  status: QuoteStatus;
  customerId: string; // "" = not linked to a customer
  customerName: string;
  customerDetails: string;
  jobName: string;
  scope: string;
  items: QuoteItem[];
  markupPercent: string;
  laborRate: string;
  laborHours: string;
  priceStyle: PriceStyle;
  terms: string;
  validDays: string;
  fromAddress: string;
  fromPhone: string;
  fromEmail: string;
  internalNotes: string;
};

export type QuoteRow = {
  id: string;
  quote_number: string;
  quote_date: string;
  status: QuoteStatus;
  customer_id: string | null;
  customer_name: string | null;
  customer_details: string | null;
  job_name: string | null;
  scope: string | null;
  items: QuoteItemRow[] | null;
  markup_percent: number | string | null;
  labor_rate: number | string | null;
  labor_hours: number | string | null;
  price_style: PriceStyle;
  terms: string | null;
  valid_days: number | null;
  from_address: string | null;
  from_phone: string | null;
  from_email: string | null;
  internal_notes: string | null;
  total: number | string | null;
  created_at: string;
  updated_at: string;
};

// ---------- numbers ----------

export function num(v: string | number | null | undefined): number {
  const n = parseFloat(String(v ?? "").replace(/[$,%\s]/g, ""));
  return Number.isFinite(n) ? n : 0;
}

export function round2(n: number): number {
  return Math.round(n * 100) / 100;
}

export function money(n: number): string {
  return "$" + round2(n).toLocaleString("en-US", { minimumFractionDigits: 2, maximumFractionDigits: 2 });
}

// A blank qty counts as 1, so "Powder coat - $350" works without typing a 1.
export function itemQty(it: QuoteItem): number {
  return it.qty.trim() === "" ? 1 : num(it.qty);
}

export function itemCost(it: QuoteItem): number {
  return itemQty(it) * num(it.unitCost);
}

export function quoteTotals(f: QuoteForm) {
  const cogs = f.items.reduce((s, it) => s + itemCost(it), 0);
  const markupPct = num(f.markupPercent);
  const markupAmt = (cogs * markupPct) / 100;
  const materials = cogs + markupAmt;
  const hours = num(f.laborHours);
  const rate = num(f.laborRate);
  const labor = rate * hours;
  const total = materials + labor;
  return { cogs, markupPct, markupAmt, materials, hours, rate, labor, total };
}

// ---------- dates (kept as plain YYYY-MM-DD so no timezone shifts a day) ----------

export function todayYmd(): string {
  const d = new Date();
  return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
}

function ymdToDate(ymd: string, addDays = 0): Date | null {
  const m = /^(\d{4})-(\d{2})-(\d{2})/.exec(ymd || "");
  if (!m) return null;
  return new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + addDays);
}

export function fmtDate(ymd: string): string {
  const d = ymdToDate(ymd);
  return d ? d.toLocaleDateString("en-US") : "";
}

export function validUntil(f: QuoteForm): string {
  if (f.validDays.trim() === "") return "";
  const days = Math.max(0, Math.floor(num(f.validDays)));
  if (!days) return "";
  const d = ymdToDate(f.quoteDate, days);
  return d ? d.toLocaleDateString("en-US") : "";
}

// Next number for today: Q-YYMMDD-01, -02, ... given the numbers already used.
export function nextQuoteNumber(existing: string[]): string {
  const t = todayYmd();
  const prefix = "Q-" + t.slice(2, 4) + t.slice(5, 7) + t.slice(8, 10) + "-";
  let max = 0;
  for (const n of existing) {
    if (!n.startsWith(prefix)) continue;
    const k = parseInt(n.slice(prefix.length), 10);
    if (Number.isFinite(k) && k > max) max = k;
  }
  return prefix + String(max + 1).padStart(2, "0");
}

// ---------- form <-> database ----------

export function blankItem(): QuoteItem {
  return { description: "", qty: "", unitCost: "" };
}

export function rowToForm(r: QuoteRow): QuoteForm {
  const items = (Array.isArray(r.items) ? r.items : []).map((it) => ({
    description: String(it.description ?? ""),
    qty: it.qty == null ? "" : String(it.qty),
    unitCost: it.unit_cost == null ? "" : String(it.unit_cost),
  }));
  return {
    quoteNumber: r.quote_number,
    quoteDate: (r.quote_date || todayYmd()).slice(0, 10),
    status: r.status,
    customerId: r.customer_id || "",
    customerName: r.customer_name || "",
    customerDetails: r.customer_details || "",
    jobName: r.job_name || "",
    scope: r.scope || "",
    items: items.length ? items : [blankItem()],
    markupPercent: r.markup_percent == null ? "" : String(Number(r.markup_percent)),
    laborRate: r.labor_rate == null ? "" : String(Number(r.labor_rate)),
    laborHours: r.labor_hours == null ? "" : String(Number(r.labor_hours)),
    priceStyle: r.price_style === "items" ? "items" : "lump",
    terms: r.terms || "",
    validDays: r.valid_days == null ? "" : String(r.valid_days),
    fromAddress: r.from_address || "",
    fromPhone: r.from_phone || "",
    fromEmail: r.from_email || "",
    internalNotes: r.internal_notes || "",
  };
}

const orNull = (s: string) => (s.trim() === "" ? null : s.trim());

// Everything the editor saves, minus company_id / created_by (added on insert).
export function formToRow(f: QuoteForm) {
  const items: QuoteItemRow[] = f.items
    .filter((it) => it.description.trim() !== "" || it.unitCost.trim() !== "")
    .map((it) => ({
      description: it.description.trim(),
      qty: it.qty.trim() === "" ? null : num(it.qty),
      unit_cost: num(it.unitCost),
    }));
  return {
    quote_number: f.quoteNumber.trim(),
    quote_date: f.quoteDate || todayYmd(),
    status: f.status,
    customer_id: f.customerId || null,
    customer_name: orNull(f.customerName),
    customer_details: orNull(f.customerDetails),
    job_name: orNull(f.jobName),
    scope: orNull(f.scope),
    items,
    markup_percent: num(f.markupPercent),
    labor_rate: num(f.laborRate),
    labor_hours: num(f.laborHours),
    price_style: f.priceStyle,
    terms: orNull(f.terms),
    valid_days: f.validDays.trim() === "" ? null : Math.max(0, Math.floor(num(f.validDays))),
    from_address: orNull(f.fromAddress),
    from_phone: orNull(f.fromPhone),
    from_email: orNull(f.fromEmail),
    internal_notes: orNull(f.internalNotes),
    total: round2(quoteTotals(f).total),
  };
}

// ---------- the customer copy ----------

function esc(s: string): string {
  return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c] as string);
}

// The two customer-facing lines, rounded to cents and forced to add up to the
// rounded total exactly.
export function customerLines(f: QuoteForm): { lines: [string, number][]; total: number } {
  const t = quoteTotals(f);
  const lines: [string, number][] = [];
  if (t.cogs) lines.push(["Materials and components", t.materials]);
  if (t.labor) lines.push(["Fabrication labor", t.labor]);
  const total = round2(t.total);
  let sum = 0;
  for (const l of lines) {
    l[1] = round2(l[1]);
    sum += l[1];
  }
  if (lines.length) lines[lines.length - 1][1] = round2(lines[lines.length - 1][1] + total - sum);
  return { lines, total };
}

const LABEL = "font-size:10px;font-weight:700;letter-spacing:.08em;color:#e8630a;text-transform:uppercase;margin:0 0 3px";
const MUTED = "color:#5b636d";

// The customer copy as HTML with inline styles, so the same markup renders in
// the on-screen preview and in the print window. Every typed value is escaped.
export function customerCopyHtml(f: QuoteForm, companyName: string): string {
  const { lines, total } = customerLines(f);
  const from = [f.fromAddress, f.fromPhone, f.fromEmail].map((s) => s.trim()).filter(Boolean);
  const until = validUntil(f);
  const block = (label: string, body: string) =>
    body.trim()
      ? `<div style="margin-top:16px"><div style="${LABEL}">${esc(label)}</div><div style="white-space:pre-wrap">${esc(body.trim())}</div></div>`
      : "";
  const meta: [string, string][] = [
    ["Quote #", f.quoteNumber],
    ["Date", fmtDate(f.quoteDate)],
    ["Valid until", until],
  ];
  return `<div style="font-family:Arial,Helvetica,sans-serif;color:#1d2126;font-size:13px;line-height:1.45">
  <div style="display:flex;justify-content:space-between;gap:16px;align-items:flex-start;border-bottom:3px solid #e8630a;padding-bottom:12px">
    <div style="font-size:22px;font-weight:800">${esc(companyName || "Your business")}</div>
    <div style="text-align:right;font-size:12px;${MUTED};white-space:pre-wrap">${from.map(esc).join("\n")}</div>
  </div>
  <div style="display:flex;justify-content:space-between;gap:16px;align-items:flex-start;margin-top:18px">
    <div style="font-size:28px;font-weight:800;letter-spacing:.04em">QUOTE</div>
    <table style="font-size:12px;border-collapse:collapse">${meta
      .filter(([, v]) => v.trim())
      .map(([k, v]) => `<tr><td style="${MUTED};padding:1px 12px 1px 0">${esc(k)}</td><td style="text-align:right;padding:1px 0">${esc(v)}</td></tr>`)
      .join("")}</table>
  </div>
  <div style="margin-top:16px"><div style="${LABEL}">Prepared for</div>
    <div style="font-weight:700;font-size:14px">${esc(f.customerName.trim() || "Customer name")}</div>
    ${f.customerDetails.trim() ? `<div style="white-space:pre-wrap;${MUTED}">${esc(f.customerDetails.trim())}</div>` : ""}
  </div>
  ${block("Project", f.jobName)}
  ${block("Scope of work", f.scope)}
  ${
    f.priceStyle === "items" && lines.length
      ? `<table style="width:100%;border-collapse:collapse;margin-top:18px;font-size:13px">
    <tr style="background:#f3f4f5"><th style="text-align:left;padding:6px 8px;font-size:11px;${MUTED}">Description</th><th style="text-align:right;padding:6px 8px;font-size:11px;${MUTED}">Amount</th></tr>
    ${lines.map(([d, a]) => `<tr><td style="padding:7px 8px;border-bottom:1px solid #e3e5e8">${esc(d)}</td><td style="padding:7px 8px;border-bottom:1px solid #e3e5e8;text-align:right">${money(a)}</td></tr>`).join("")}
  </table>`
      : ""
  }
  <div style="display:flex;justify-content:flex-end;margin-top:18px">
    <div style="display:flex;justify-content:space-between;gap:24px;min-width:260px;background:#2b3139;color:#fff;padding:10px 14px;border-radius:4px;font-weight:800">
      <span>TOTAL</span><span style="font-size:17px">${money(total)}</span>
    </div>
  </div>
  ${block("Terms", f.terms)}
  <div style="display:flex;justify-content:space-between;gap:24px;margin-top:44px;font-size:11px;${MUTED}">
    <div style="flex:1;max-width:320px;border-top:1px solid #1d2126;padding-top:4px">Accepted by</div>
    <div style="width:160px;border-top:1px solid #1d2126;padding-top:4px">Date</div>
  </div>
</div>`;
}

// A whole printable page. The title becomes the suggested file name when the
// person picks "Save as PDF" in the print dialog.
export function customerCopyDocument(f: QuoteForm, companyName: string): string {
  const title = (f.quoteNumber.trim() || "Quote") + (f.customerName.trim() ? " - " + f.customerName.trim() : "");
  return `<!doctype html><html><head><meta charset="utf-8"><title>${esc(title)}</title>
<style>@page{size:letter;margin:0.6in}html,body{margin:0;background:#fff;-webkit-print-color-adjust:exact;print-color-adjust:exact}</style>
</head><body>${customerCopyHtml(f, companyName)}</body></html>`;
}
