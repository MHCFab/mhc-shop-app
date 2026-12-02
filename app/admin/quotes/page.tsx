"use client";

// Quotes list (QUOTES-V1). Admin only - the quotes table has no employee or
// customer policy, so nobody else can read costs or markup.

import { useEffect, useMemo, useState, useCallback } from "react";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { createClient } from "../../lib/supabase";
import { QUOTE_STATUSES, QuoteStatus, fmtDate, money, num } from "../../lib/quote";

type ListRow = {
  id: string;
  quote_number: string;
  quote_date: string;
  status: QuoteStatus;
  customer_name: string | null;
  job_name: string | null;
  total: number | string | null;
};

type Filter = "all" | "open" | QuoteStatus;

export default function QuotesPage() {
  const supabase = createClient();
  const router = useRouter();
  const [rows, setRows] = useState<ListRow[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState<string | null>(null);
  const [filter, setFilter] = useState<Filter>("open");
  const [search, setSearch] = useState("");

  const load = useCallback(async () => {
    setLoading(true);
    const { data, error } = await supabase
      .from("quotes")
      .select("id, quote_number, quote_date, status, customer_name, job_name, total")
      .order("quote_date", { ascending: false })
      .order("created_at", { ascending: false });
    if (error) setError(error.message);
    else setRows((data || []) as unknown as ListRow[]);
    setLoading(false);
  }, [supabase]);

  useEffect(() => {
    load();
  }, [load]);

  const counts = useMemo(() => {
    const c: Record<string, number> = { all: rows.length, open: 0, draft: 0, sent: 0, won: 0, lost: 0 };
    for (const r of rows) {
      c[r.status] = (c[r.status] || 0) + 1;
      if (r.status === "draft" || r.status === "sent") c.open += 1;
    }
    return c;
  }, [rows]);

  const openValue = useMemo(
    () => rows.filter((r) => r.status === "draft" || r.status === "sent").reduce((s, r) => s + num(r.total), 0),
    [rows]
  );

  const filtered = useMemo(() => {
    const q = search.trim().toLowerCase();
    return rows.filter((r) => {
      if (filter === "open" && !(r.status === "draft" || r.status === "sent")) return false;
      if (filter !== "all" && filter !== "open" && r.status !== filter) return false;
      if (!q) return true;
      return [r.quote_number, r.customer_name, r.job_name].some((v) => (v || "").toLowerCase().includes(q));
    });
  }, [rows, filter, search]);

  const filters: { value: Filter; label: string }[] = [
    { value: "open", label: "Open" },
    ...QUOTE_STATUSES.map((s) => ({ value: s.value as Filter, label: s.label })),
    { value: "all", label: "All" },
  ];

  return (
    <div className="max-w-7xl mx-auto px-4 py-8">
      <div className="flex items-center justify-between mb-6 gap-4 flex-wrap">
        <div>
          <h1 className="text-3xl font-bold text-gray-900">Quotes</h1>
          <p className="text-gray-600 mt-1">
            Price a job from material, markup and labor, then print a clean customer copy. Your costs and markup never show on it.
          </p>
        </div>
        <Link href="/admin/quotes/new" className="bg-blue-600 text-white px-4 py-2 rounded-md font-medium hover:bg-blue-700 transition-colors">
          New quote
        </Link>
      </div>

      {error && <div className="mb-4 p-3 bg-red-50 border border-red-200 text-red-700 rounded-md text-sm">{error}</div>}

      <div className="flex flex-wrap items-center gap-2 mb-4">
        {filters.map((f) => (
          <button
            key={f.value}
            onClick={() => setFilter(f.value)}
            className={
              "px-3 py-1.5 rounded-md text-sm font-medium border transition-colors " +
              (filter === f.value ? "bg-gray-900 text-white border-gray-900" : "bg-white text-gray-700 border-gray-300 hover:bg-gray-50")
            }
          >
            {f.label} <span className="opacity-70">({counts[f.value] || 0})</span>
          </button>
        ))}
        <span className="text-sm text-gray-600 ml-auto">
          Open quotes out for a decision: <span className="font-semibold text-gray-900">{money(openValue)}</span>
        </span>
      </div>

      <input
        type="text"
        placeholder="Search by quote #, customer, or job..."
        value={search}
        onChange={(e) => setSearch(e.target.value)}
        className="w-full px-3 py-2 border border-gray-300 rounded-md text-gray-900 focus:outline-none focus:ring-2 focus:ring-blue-500 mb-4"
      />

      {loading ? (
        <p className="text-gray-600">Loading...</p>
      ) : filtered.length === 0 ? (
        <div className="bg-white border border-gray-200 rounded-lg p-8 text-center">
          <p className="text-gray-600">
            {rows.length === 0 ? "No quotes yet. Click New quote to write your first one." : "No quotes match."}
          </p>
        </div>
      ) : (
        <div className="bg-white border border-gray-200 rounded-lg overflow-x-auto">
          <table className="w-full">
            <thead className="bg-gray-50 border-b border-gray-200">
              <tr>
                <th className="text-left px-4 py-3 text-sm font-semibold text-gray-700">Quote #</th>
                <th className="text-left px-4 py-3 text-sm font-semibold text-gray-700">Date</th>
                <th className="text-left px-4 py-3 text-sm font-semibold text-gray-700">Customer</th>
                <th className="text-left px-4 py-3 text-sm font-semibold text-gray-700">Job</th>
                <th className="text-right px-4 py-3 text-sm font-semibold text-gray-700">Total</th>
                <th className="text-left px-4 py-3 text-sm font-semibold text-gray-700">Status</th>
              </tr>
            </thead>
            <tbody>
              {filtered.map((r) => {
                const st = QUOTE_STATUSES.find((s) => s.value === r.status);
                return (
                  <tr
                    key={r.id}
                    onClick={() => router.push("/admin/quotes/" + r.id)}
                    className="border-b border-gray-100 last:border-0 hover:bg-gray-50 cursor-pointer"
                  >
                    <td className="px-4 py-3 text-sm font-medium">
                      <Link href={"/admin/quotes/" + r.id} className="text-blue-600 hover:text-blue-800" onClick={(e) => e.stopPropagation()}>
                        {r.quote_number}
                      </Link>
                    </td>
                    <td className="px-4 py-3 text-sm text-gray-600">{fmtDate(r.quote_date)}</td>
                    <td className="px-4 py-3 text-sm text-gray-900">{r.customer_name || "-"}</td>
                    <td className="px-4 py-3 text-sm text-gray-700">{r.job_name || "-"}</td>
                    <td className="px-4 py-3 text-sm text-gray-900 text-right font-mono">{money(num(r.total))}</td>
                    <td className="px-4 py-3 text-sm">
                      <span className={"inline-flex items-center px-2 py-0.5 rounded-full text-xs font-medium " + (st?.color || "")}>
                        {st?.label || r.status}
                      </span>
                    </td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        </div>
      )}
    </div>
  );
}
