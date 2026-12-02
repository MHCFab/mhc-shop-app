"use client";

// Quote editor (QUOTES-V1). /admin/quotes/new writes a new quote;
// /admin/quotes/<id> opens a saved one. Math and the customer copy live in
// app/lib/quote.ts so this page and the list agree.

import { useCallback, useEffect, useMemo, useState, type MouseEvent } from "react";
import Link from "next/link";
import { useParams, useRouter } from "next/navigation";
import { createClient } from "../../../lib/supabase";
import {
  DEFAULT_TERMS,
  QUOTE_STATUSES,
  QuoteForm,
  QuoteItem,
  QuoteRow,
  QuoteStatus,
  blankItem,
  customerCopyDocument,
  customerCopyHtml,
  formToRow,
  itemCost,
  money,
  nextQuoteNumber,
  quoteTotals,
  rowToForm,
  todayYmd,
} from "../../../lib/quote";

type Customer = {
  id: string;
  name: string;
  contact_name: string | null;
  phone: string | null;
  email: string | null;
  address: string | null;
  labor_rate_per_hour: number | string | null;
  is_active: boolean;
};

type LastQuote = {
  terms: string | null;
  valid_days: number | null;
  price_style: string | null;
  from_address: string | null;
  from_phone: string | null;
  from_email: string | null;
};

const INPUT =
  "w-full px-3 py-2 border border-gray-300 rounded-md text-gray-900 bg-white focus:outline-none focus:ring-2 focus:ring-blue-500";
const LABEL = "block text-sm font-medium text-gray-700 mb-1";
const CARD = "bg-white border border-gray-200 rounded-lg p-5";

// Today's numbers start with this, e.g. "Q-261202-".
function todaysPrefix(): string {
  return nextQuoteNumber([]).slice(0, -2);
}

function saveErrorText(e: { code?: string; message: string }, quoteNumber: string): string {
  if (e.code === "23505") return "Quote number " + quoteNumber + " is already used. Change it and save again.";
  return "Could not save: " + e.message;
}

export default function QuoteEditorPage() {
  const supabase = createClient();
  const router = useRouter();
  const params = useParams<{ id: string }>();
  const id = params.id;
  const isNew = id === "new";

  const [form, setForm] = useState<QuoteForm | null>(null);
  const [companyId, setCompanyId] = useState<string | null>(null);
  const [companyName, setCompanyName] = useState("");
  const [userId, setUserId] = useState<string | null>(null);
  const [shopRate, setShopRate] = useState<number | null>(null);
  const [customers, setCustomers] = useState<Customer[]>([]);
  const [loading, setLoading] = useState(true);
  const [notFound, setNotFound] = useState(false);
  const [saving, setSaving] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [message, setMessage] = useState<string | null>(null);
  const [deleteArmed, setDeleteArmed] = useState(false);

  const load = useCallback(async () => {
    setLoading(true);
    setError(null);
    setNotFound(false);
    const {
      data: { user },
    } = await supabase.auth.getUser();
    if (!user) {
      setLoading(false);
      return;
    }
    setUserId(user.id);
    const { data: profile } = await supabase.from("profiles").select("company_id").eq("id", user.id).single();
    if (!profile) {
      setLoading(false);
      return;
    }
    setCompanyId(profile.company_id);

    const [companyRes, custRes] = await Promise.all([
      supabase
        .from("companies")
        .select("name, shop_labor_rate_per_hour, material_markup_percent")
        .eq("id", profile.company_id)
        .single(),
      supabase
        .from("customers")
        .select("id, name, contact_name, phone, email, address, labor_rate_per_hour, is_active")
        .order("name"),
    ]);
    const company = companyRes.data as {
      name: string | null;
      shop_labor_rate_per_hour: number | string | null;
      material_markup_percent: number | string | null;
    } | null;
    const rate = company?.shop_labor_rate_per_hour != null ? Number(company.shop_labor_rate_per_hour) : null;
    setCompanyName(company?.name || "");
    setShopRate(rate);
    setCustomers((custRes.data || []) as unknown as Customer[]);

    if (isNew) {
      // A new quote copies your letterhead, terms and "valid for" from the
      // last quote you saved, so they only get typed once.
      const [lastRes, numsRes] = await Promise.all([
        supabase
          .from("quotes")
          .select("terms, valid_days, price_style, from_address, from_phone, from_email")
          .order("created_at", { ascending: false })
          .limit(1)
          .maybeSingle(),
        supabase.from("quotes").select("quote_number").like("quote_number", todaysPrefix() + "%"),
      ]);
      if (lastRes.error) {
        setError("Could not reach the quotes table: " + lastRes.error.message + " (has quotes-schema.sql been run?)");
      }
      const last = lastRes.data as LastQuote | null;
      const used = ((numsRes.data || []) as { quote_number: string }[]).map((r) => r.quote_number);
      setForm({
        quoteNumber: nextQuoteNumber(used),
        quoteDate: todayYmd(),
        status: "draft",
        customerId: "",
        customerName: "",
        customerDetails: "",
        jobName: "",
        scope: "",
        items: [blankItem()],
        markupPercent: company?.material_markup_percent != null ? String(Number(company.material_markup_percent)) : "",
        laborRate: rate != null ? String(rate) : "",
        laborHours: "",
        priceStyle: last?.price_style === "items" ? "items" : "lump",
        terms: last ? last.terms || "" : DEFAULT_TERMS,
        validDays: last ? (last.valid_days == null ? "" : String(last.valid_days)) : "30",
        fromAddress: last?.from_address || "",
        fromPhone: last?.from_phone || "",
        fromEmail: last?.from_email || "",
        internalNotes: "",
      });
    } else {
      const { data, error } = await supabase.from("quotes").select("*").eq("id", id).maybeSingle();
      if (error) setError(error.message);
      if (!data) {
        setNotFound(true);
        setForm(null);
      } else {
        setForm(rowToForm(data as unknown as QuoteRow));
      }
    }
    setDirty(false);
    setLoading(false);
  }, [supabase, id, isNew]);

  useEffect(() => {
    load();
  }, [load]);

  // Warn before closing the tab or refreshing with unsaved changes.
  useEffect(() => {
    if (!dirty) return;
    const h = (e: BeforeUnloadEvent) => {
      e.preventDefault();
      e.returnValue = "";
    };
    window.addEventListener("beforeunload", h);
    return () => window.removeEventListener("beforeunload", h);
  }, [dirty]);

  const totals = useMemo(() => (form ? quoteTotals(form) : null), [form]);
  const previewHtml = useMemo(() => (form ? customerCopyHtml(form, companyName) : ""), [form, companyName]);

  function update(patch: Partial<QuoteForm>) {
    setForm((f) => (f ? { ...f, ...patch } : f));
    setDirty(true);
    setMessage(null);
  }

  function updateItem(i: number, patch: Partial<QuoteItem>) {
    if (!form) return;
    update({ items: form.items.map((it, k) => (k === i ? { ...it, ...patch } : it)) });
  }

  function addItem() {
    if (!form) return;
    update({ items: [...form.items, blankItem()] });
  }

  function removeItem(i: number) {
    if (!form) return;
    const items = form.items.filter((_, k) => k !== i);
    update({ items: items.length ? items : [blankItem()] });
  }

  // Picking a customer fills the name, contact block and labor rate (theirs if
  // they have one, otherwise the shop rate). All of it stays editable.
  function pickCustomer(cid: string) {
    if (!form) return;
    if (!cid) {
      update({ customerId: "" });
      return;
    }
    const c = customers.find((x) => x.id === cid);
    if (!c) return;
    const details = [c.contact_name, c.address, c.phone, c.email]
      .map((s) => (s || "").trim())
      .filter(Boolean)
      .join("\n");
    const rate = c.labor_rate_per_hour != null ? Number(c.labor_rate_per_hour) : shopRate;
    update({
      customerId: c.id,
      customerName: c.name,
      customerDetails: details,
      laborRate: rate != null ? String(rate) : form.laborRate,
    });
  }

  async function save() {
    if (!form || !companyId || saving) return;
    if (!form.quoteNumber.trim()) {
      setError("Give the quote a number before saving.");
      return;
    }
    setSaving(true);
    setError(null);
    setMessage(null);
    const row = formToRow(form);
    if (isNew) {
      const { data, error } = await supabase
        .from("quotes")
        .insert({ ...row, company_id: companyId, created_by: userId })
        .select("id")
        .single();
      setSaving(false);
      if (error || !data) {
        setError(error ? saveErrorText(error, row.quote_number) : "Could not save the quote.");
        return;
      }
      setDirty(false);
      router.replace("/admin/quotes/" + (data as { id: string }).id);
      return;
    }
    const { error } = await supabase
      .from("quotes")
      .update({ ...row, updated_at: new Date().toISOString() })
      .eq("id", id);
    setSaving(false);
    if (error) {
      setError(saveErrorText(error, row.quote_number));
      return;
    }
    setDirty(false);
    setMessage("Saved.");
  }

  // Copy this quote into a new draft with today's date and the next number.
  async function duplicate() {
    if (!form || !companyId || isNew || dirty || saving) return;
    setSaving(true);
    setError(null);
    const { data: nums } = await supabase.from("quotes").select("quote_number").like("quote_number", todaysPrefix() + "%");
    const copy: QuoteForm = {
      ...form,
      quoteNumber: nextQuoteNumber(((nums || []) as { quote_number: string }[]).map((r) => r.quote_number)),
      quoteDate: todayYmd(),
      status: "draft",
      items: form.items.map((it) => ({ ...it })),
    };
    const row = formToRow(copy);
    const { data, error } = await supabase
      .from("quotes")
      .insert({ ...row, company_id: companyId, created_by: userId })
      .select("id")
      .single();
    setSaving(false);
    if (error || !data) {
      setError(error ? saveErrorText(error, row.quote_number) : "Could not copy the quote.");
      return;
    }
    router.push("/admin/quotes/" + (data as { id: string }).id);
  }

  async function remove() {
    if (isNew || saving) return;
    if (!deleteArmed) {
      setDeleteArmed(true);
      setTimeout(() => setDeleteArmed(false), 3000);
      return;
    }
    setSaving(true);
    const { error } = await supabase.from("quotes").delete().eq("id", id);
    setSaving(false);
    if (error) {
      setError("Could not delete: " + error.message);
      return;
    }
    setDirty(false);
    router.push("/admin/quotes");
  }

  // Opens the customer copy in its own window and brings up the print dialog.
  // Pick "Save as PDF" there to email it.
  function printCopy() {
    if (!form) return;
    const w = window.open("", "_blank");
    if (!w) {
      setError("Your browser blocked the print window. Allow pop-ups for this site and try again.");
      return;
    }
    w.document.open();
    w.document.write(customerCopyDocument(form, companyName));
    w.document.close();
    w.focus();
    setTimeout(() => w.print(), 300);
  }

  function leaveGuard(e: MouseEvent) {
    if (dirty && !window.confirm("You have unsaved changes on this quote. Leave without saving?")) e.preventDefault();
  }

  if (loading) {
    return (
      <div className="max-w-7xl mx-auto px-4 py-8">
        <p className="text-gray-600">Loading...</p>
      </div>
    );
  }

  if (notFound || !form || !totals) {
    return (
      <div className="max-w-7xl mx-auto px-4 py-8">
        <Link href="/admin/quotes" className="text-blue-600 hover:text-blue-800 text-sm">&larr; Quotes</Link>
        <div className="mt-4 bg-white border border-gray-200 rounded-lg p-8 text-center">
          <p className="text-gray-600">{error || "This quote was not found. It may have been deleted."}</p>
        </div>
      </div>
    );
  }

  const pickable = customers.filter((c) => c.is_active || c.id === form.customerId);
  const status = QUOTE_STATUSES.find((s) => s.value === form.status);

  return (
    <div className="max-w-7xl mx-auto px-4 py-8">
      <Link href="/admin/quotes" onClick={leaveGuard} className="text-blue-600 hover:text-blue-800 text-sm">
        &larr; Quotes
      </Link>

      <div className="flex items-center justify-between gap-4 flex-wrap mt-2 mb-6">
        <div className="flex items-center gap-3 flex-wrap">
          <h1 className="text-3xl font-bold text-gray-900">{isNew ? "New quote" : "Quote " + form.quoteNumber}</h1>
          {!isNew && status && (
            <span className={"inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium " + status.color}>{status.label}</span>
          )}
          {dirty && <span className="text-sm text-amber-700">Unsaved changes</span>}
        </div>
      </div>

      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 rounded-md text-sm">{error}</div>}
      {message && <div className="mb-4 p-3 bg-green-50 border border-green-200 text-green-800 rounded-md text-sm">{message}</div>}

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-start">
        {/* ---------------- left: the form ---------------- */}
        <div className="lg:col-span-2 space-y-6">
          <div className={CARD}>
            <h2 className="text-lg font-semibold text-gray-900 mb-4">Customer and job</h2>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
              <div>
                <label className={LABEL}>Customer</label>
                <select value={form.customerId} onChange={(e) => pickCustomer(e.target.value)} className={INPUT}>
                  <option value="">Not in my customers list</option>
                  {pickable.map((c) => (
                    <option key={c.id} value={c.id}>
                      {c.name}
                      {c.is_active ? "" : " (inactive)"}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={LABEL}>Name on the quote</label>
                <input
                  type="text"
                  value={form.customerName}
                  onChange={(e) => update({ customerName: e.target.value })}
                  placeholder="Company or person"
                  className={INPUT}
                />
              </div>
              <div className="sm:col-span-2">
                <label className={LABEL}>
                  Customer contact / address <span className="font-normal text-gray-500">(optional, one per line)</span>
                </label>
                <textarea
                  rows={3}
                  value={form.customerDetails}
                  onChange={(e) => update({ customerDetails: e.target.value })}
                  className={INPUT}
                />
              </div>
              <div className="sm:col-span-2">
                <label className={LABEL}>Job name</label>
                <input
                  type="text"
                  value={form.jobName}
                  onChange={(e) => update({ jobName: e.target.value })}
                  placeholder="e.g. Dumpster enclosure gates"
                  className={INPUT}
                />
              </div>
              <div>
                <label className={LABEL}>Quote number</label>
                <input type="text" value={form.quoteNumber} onChange={(e) => update({ quoteNumber: e.target.value })} className={INPUT} />
              </div>
              <div className="grid grid-cols-2 gap-3">
                <div>
                  <label className={LABEL}>Date</label>
                  <input type="date" value={form.quoteDate} onChange={(e) => update({ quoteDate: e.target.value })} className={INPUT} />
                </div>
                <div>
                  <label className={LABEL}>Valid (days)</label>
                  <input
                    type="text"
                    inputMode="numeric"
                    value={form.validDays}
                    onChange={(e) => update({ validDays: e.target.value })}
                    className={INPUT}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className={CARD}>
            <h2 className="text-lg font-semibold text-gray-900">Material and components (COGS)</h2>
            <p className="text-sm text-gray-500 mt-1 mb-4">
              Everything you buy for the job at your cost: steel, parts, hardware, powder coat, galvanizing, outside vendors. No labor here.
              Leave quantity blank for 1.
            </p>
            <div className="hidden sm:grid grid-cols-12 gap-2 text-xs font-semibold text-gray-500 uppercase tracking-wide mb-1">
              <div className="col-span-5">Description</div>
              <div className="col-span-2">Qty</div>
              <div className="col-span-2">Unit cost</div>
              <div className="col-span-2 text-right">Line cost</div>
              <div className="col-span-1"></div>
            </div>
            <div className="space-y-2">
              {form.items.map((it, i) => (
                <div key={i} className="grid grid-cols-12 gap-2 items-center border-b border-gray-100 pb-2 sm:border-0 sm:pb-0">
                  <input
                    type="text"
                    value={it.description}
                    onChange={(e) => updateItem(i, { description: e.target.value })}
                    placeholder="e.g. 2x2x1/8 sq tube, 24' stick"
                    className={INPUT + " col-span-12 sm:col-span-5"}
                  />
                  <input
                    type="text"
                    inputMode="decimal"
                    value={it.qty}
                    onChange={(e) => updateItem(i, { qty: e.target.value })}
                    placeholder="1"
                    className={INPUT + " col-span-3 sm:col-span-2"}
                  />
                  <input
                    type="text"
                    inputMode="decimal"
                    value={it.unitCost}
                    onChange={(e) => updateItem(i, { unitCost: e.target.value })}
                    placeholder="$0.00"
                    className={INPUT + " col-span-4 sm:col-span-2"}
                  />
                  <div className="col-span-3 sm:col-span-2 text-right font-mono text-sm text-gray-900">{money(itemCost(it))}</div>
                  <button
                    type="button"
                    onClick={() => removeItem(i)}
                    title="Remove this line"
                    className="col-span-2 sm:col-span-1 h-10 border border-gray-300 rounded-md text-gray-500 hover:text-red-600 hover:border-red-400"
                  >
                    &times;
                  </button>
                </div>
              ))}
            </div>
            <button
              type="button"
              onClick={addItem}
              className="mt-3 px-3 py-2 border border-dashed border-gray-300 rounded-md text-sm font-medium text-blue-600 hover:bg-blue-50"
            >
              + Add line
            </button>
            <div className="grid grid-cols-1 sm:grid-cols-2 gap-4 mt-5">
              <div>
                <label className={LABEL}>Markup on COGS (%)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={form.markupPercent}
                  onChange={(e) => update({ markupPercent: e.target.value })}
                  className={INPUT}
                />
                <p className="text-xs text-gray-500 mt-1">A new quote starts with your material markup from Settings.</p>
              </div>
              <div className="sm:text-right sm:pt-7 text-sm text-gray-700">
                COGS <span className="font-mono font-semibold text-gray-900">{money(totals.cogs)}</span>
              </div>
            </div>
          </div>

          <div className={CARD}>
            <h2 className="text-lg font-semibold text-gray-900 mb-4">Labor</h2>
            <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
              <div>
                <label className={LABEL}>Labor rate ($/hr)</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={form.laborRate}
                  onChange={(e) => update({ laborRate: e.target.value })}
                  className={INPUT}
                />
              </div>
              <div>
                <label className={LABEL}>Estimated hours</label>
                <input
                  type="text"
                  inputMode="decimal"
                  value={form.laborHours}
                  onChange={(e) => update({ laborHours: e.target.value })}
                  placeholder="0"
                  className={INPUT}
                />
              </div>
              <div className="sm:text-right sm:pt-7 text-sm text-gray-700">
                Labor <span className="font-mono font-semibold text-gray-900">{money(totals.labor)}</span>
              </div>
            </div>
            <p className="text-xs text-gray-500 mt-2">
              Picking a customer uses their labor rate if they have one, otherwise your shop rate from Settings. Count setup and cleanup in the hours.
            </p>
          </div>

          <div className={CARD}>
            <h2 className="text-lg font-semibold text-gray-900">Customer copy</h2>
            <p className="text-sm text-gray-500 mt-1 mb-4">What the customer sees. Your costs and markup are never on it.</p>
            <div className="space-y-4">
              <div>
                <label className={LABEL}>Scope of work</label>
                <textarea
                  rows={4}
                  value={form.scope}
                  onChange={(e) => update({ scope: e.target.value })}
                  placeholder="e.g. Fabricate and deliver two 6' x 8' dumpster enclosure gates with heavy hinges and cane bolts, powder coated black."
                  className={INPUT}
                />
              </div>
              <div className="grid grid-cols-1 sm:grid-cols-2 gap-4">
                <div>
                  <label className={LABEL}>Show the price as</label>
                  <select
                    value={form.priceStyle}
                    onChange={(e) => update({ priceStyle: e.target.value === "items" ? "items" : "lump" })}
                    className={INPUT}
                  >
                    <option value="lump">Lump sum (total only)</option>
                    <option value="items">Materials and labor shown separately</option>
                  </select>
                </div>
              </div>
              <div>
                <label className={LABEL}>Terms</label>
                <textarea rows={2} value={form.terms} onChange={(e) => update({ terms: e.target.value })} className={INPUT} />
              </div>
              <div>
                <p className="text-sm font-medium text-gray-700 mb-1">
                  Your info at the top <span className="font-normal text-gray-500">(carried over from your last quote)</span>
                </p>
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <input
                    type="text"
                    value={form.fromAddress}
                    onChange={(e) => update({ fromAddress: e.target.value })}
                    placeholder="Address"
                    className={INPUT}
                  />
                  <input
                    type="text"
                    inputMode="tel"
                    value={form.fromPhone}
                    onChange={(e) => update({ fromPhone: e.target.value })}
                    placeholder="Phone"
                    className={INPUT}
                  />
                  <input
                    type="text"
                    inputMode="email"
                    value={form.fromEmail}
                    onChange={(e) => update({ fromEmail: e.target.value })}
                    placeholder="Email"
                    className={INPUT}
                  />
                </div>
              </div>
            </div>
          </div>

          <div className={CARD}>
            <h2 className="text-lg font-semibold text-gray-900">Internal notes</h2>
            <p className="text-sm text-gray-500 mt-1 mb-3">Just for you. Never printed.</p>
            <textarea
              rows={3}
              value={form.internalNotes}
              onChange={(e) => update({ internalNotes: e.target.value })}
              placeholder="e.g. Priced off drawing rev B. Steel price from supplier quote 11/30."
              className={INPUT}
            />
          </div>
        </div>

        {/* ---------------- right: summary + actions ---------------- */}
        <div className="lg:sticky lg:top-4 space-y-4">
          <div className={CARD}>
            <h2 className="text-lg font-semibold text-gray-900 mb-3">Quote summary</h2>
            <table className="w-full text-sm">
              <tbody>
                <tr>
                  <td className="py-1.5 text-gray-700">COGS</td>
                  <td className="py-1.5 text-right font-mono">{money(totals.cogs)}</td>
                </tr>
                <tr>
                  <td className="py-1.5 text-gray-700">Markup ({totals.markupPct}% on COGS)</td>
                  <td className="py-1.5 text-right font-mono">{money(totals.markupAmt)}</td>
                </tr>
                <tr className="border-t border-gray-200">
                  <td className="py-1.5 font-semibold text-gray-900">Materials and components price</td>
                  <td className="py-1.5 text-right font-mono font-semibold">{money(totals.materials)}</td>
                </tr>
                <tr>
                  <td className="py-1.5 text-gray-700">
                    Labor ({totals.hours} hr &times; {money(totals.rate)})
                  </td>
                  <td className="py-1.5 text-right font-mono">{money(totals.labor)}</td>
                </tr>
                <tr className="border-t-2 border-gray-900">
                  <td className="pt-2 text-lg font-bold text-gray-900">Quote total</td>
                  <td className="pt-2 text-right font-mono text-lg font-bold">{money(totals.total)}</td>
                </tr>
              </tbody>
            </table>
            {totals.total > 0 && (
              <p className="text-xs text-gray-500 mt-3">
                Markup earned {money(totals.markupAmt)}. Labor is {Math.round((totals.labor / totals.total) * 100)}% of the price.
              </p>
            )}
          </div>

          <div className={CARD + " space-y-3"}>
            <div>
              <label className={LABEL}>Status</label>
              <select value={form.status} onChange={(e) => update({ status: e.target.value as QuoteStatus })} className={INPUT}>
                {QUOTE_STATUSES.map((s) => (
                  <option key={s.value} value={s.value}>
                    {s.label}
                  </option>
                ))}
              </select>
            </div>
            <button
              type="button"
              onClick={save}
              disabled={saving}
              className="w-full bg-blue-600 text-white px-4 py-2 rounded-md font-medium hover:bg-blue-700 disabled:opacity-50 transition-colors"
            >
              {saving ? "Saving..." : isNew ? "Save quote" : "Save changes"}
            </button>
            <button
              type="button"
              onClick={printCopy}
              className="w-full bg-gray-900 text-white px-4 py-2 rounded-md font-medium hover:bg-gray-700 transition-colors"
            >
              Print / save PDF for customer
            </button>
            {!isNew && (
              <div className="flex gap-2">
                <button
                  type="button"
                  onClick={duplicate}
                  disabled={saving || dirty}
                  title={dirty ? "Save your changes first" : "Copy this quote into a new draft"}
                  className="flex-1 px-3 py-2 border border-gray-300 rounded-md text-sm font-medium text-gray-700 hover:bg-gray-50 disabled:opacity-50"
                >
                  Duplicate
                </button>
                <button
                  type="button"
                  onClick={remove}
                  disabled={saving}
                  className={
                    "flex-1 px-3 py-2 border rounded-md text-sm font-medium disabled:opacity-50 " +
                    (deleteArmed ? "bg-red-600 border-red-600 text-white" : "border-red-300 text-red-600 hover:bg-red-50")
                  }
                >
                  {deleteArmed ? "Click again to delete" : "Delete"}
                </button>
              </div>
            )}
          </div>
        </div>
      </div>

      {/* ---------------- the customer copy, as it will print ---------------- */}
      <div className="mt-8">
        <h2 className="text-lg font-semibold text-gray-900 mb-1">Customer copy preview</h2>
        <p className="text-sm text-gray-500 mb-3">This is exactly what prints. In the print window, choose &quot;Save as PDF&quot; to email it.</p>
        <div className="bg-white border border-gray-200 rounded-lg shadow-sm p-8 max-w-3xl" dangerouslySetInnerHTML={{ __html: previewHtml }} />
      </div>
    </div>
  );
}
