-- ============================================================
-- ShopWorks: saved customer quotes (QUOTES-V1)
-- Review this, then run it in the Supabase SQL Editor.
--
-- Purely ADDITIVE. One new table. No existing table, column,
-- policy or row is modified or deleted. Safe to run twice.
--
-- What it gives you:
--   * A Quotes page. Each quote holds the customer, job name,
--     itemized material lines, markup %, labor rate and hours,
--     the scope/terms for the customer copy, and a status
--     (draft / sent / won / lost).
--   * Material lines live inside the quote row (the "items"
--     column) rather than in a second table, so a quote is
--     always saved or not saved as one piece.
--
-- Who can see it: ADMINS ONLY, inside their own shop. Employees
-- and customer portal logins get no policy at all, so your costs
-- and markup never reach the floor or a customer.
-- ============================================================

-- ------------------------------------------------------------
-- 1) The table.
--    customer_id is optional: a quote can be for a prospect who
--    is not in your Customers list yet. If a customer is later
--    deleted, the quote stays and keeps the typed name.
--    total is a snapshot so the list page never has to redo math.
-- ------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.quotes (
  id               uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  company_id       uuid NOT NULL REFERENCES public.companies(id) ON DELETE CASCADE,
  quote_number     text NOT NULL CHECK (btrim(quote_number) <> ''),
  quote_date       date NOT NULL DEFAULT current_date,
  status           text NOT NULL DEFAULT 'draft'
                     CHECK (status IN ('draft', 'sent', 'won', 'lost')),
  customer_id      uuid REFERENCES public.customers(id) ON DELETE SET NULL,
  customer_name    text,
  customer_details text,
  job_name         text,
  scope            text,
  items            jsonb NOT NULL DEFAULT '[]'::jsonb
                     CHECK (jsonb_typeof(items) = 'array'),
  markup_percent   numeric NOT NULL DEFAULT 0,
  labor_rate       numeric NOT NULL DEFAULT 0,
  labor_hours      numeric NOT NULL DEFAULT 0,
  price_style      text NOT NULL DEFAULT 'lump'
                     CHECK (price_style IN ('lump', 'items')),
  terms            text,
  valid_days       integer CHECK (valid_days IS NULL OR valid_days >= 0),
  from_address     text,
  from_phone       text,
  from_email       text,
  internal_notes   text,
  total            numeric NOT NULL DEFAULT 0,
  created_by       uuid REFERENCES public.profiles(id) ON DELETE SET NULL,
  created_at       timestamptz NOT NULL DEFAULT now(),
  updated_at       timestamptz NOT NULL DEFAULT now(),
  CONSTRAINT quotes_company_number_key UNIQUE (company_id, quote_number)
);

ALTER TABLE public.quotes ENABLE ROW LEVEL SECURITY;

-- Admins only, only inside their own shop. The extra check on
-- customer_id stops a quote from pointing at another shop's
-- customer.
DROP POLICY IF EXISTS quotes_admin_all ON public.quotes;
CREATE POLICY quotes_admin_all ON public.quotes
  FOR ALL
  USING (company_id = current_company_id() AND is_admin())
  WITH CHECK (
    company_id = current_company_id()
    AND is_admin()
    AND (
      customer_id IS NULL
      OR EXISTS (
        SELECT 1 FROM public.customers c
         WHERE c.id = customer_id
           AND c.company_id = current_company_id()
      )
    )
  );

CREATE INDEX IF NOT EXISTS idx_quotes_company_date
  ON public.quotes (company_id, quote_date DESC);

-- ------------------------------------------------------------
-- 2) Let the API see the new table (then wait ~10 seconds).
-- ------------------------------------------------------------
NOTIFY pgrst, 'reload schema';

-- ------------------------------------------------------------
-- 3) Read-only check. Expect exactly one row:
--    table_present = t, rls_on = t, policy_count = 1,
--    quote_rows = 0 (on the first run).
-- ------------------------------------------------------------
SELECT
  (SELECT count(*) FROM pg_tables
    WHERE schemaname = 'public' AND tablename = 'quotes') = 1 AS table_present,
  (SELECT c.relrowsecurity FROM pg_class c
     JOIN pg_namespace n ON n.oid = c.relnamespace
    WHERE n.nspname = 'public' AND c.relname = 'quotes')    AS rls_on,
  (SELECT count(*) FROM pg_policies
    WHERE schemaname = 'public' AND tablename = 'quotes')   AS policy_count,
  (SELECT count(*) FROM public.quotes)                      AS quote_rows;
