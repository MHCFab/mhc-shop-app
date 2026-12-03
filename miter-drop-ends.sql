-- miter-drop-ends.sql  (DROP-MITER-END)
-- Lets a drop remember that one end is already mitered, so the cutting nest
-- can start a part with the same miter right on that end.
--
-- What it does: adds three EMPTY columns to raw_material_inventory. No existing
-- row is changed - every drop already on the rack stays exactly as it is and is
-- treated as square. Only drops saved by a nest's Apply from now on fill them in.
-- No policies change (rows are still gated by company_id the same way).
--
-- Safe to run twice (IF NOT EXISTS). Run PART 1, then PART 2.

-- ===================== PART 1: the columns =====================
alter table raw_material_inventory
  add column if not exists end_miter_angle numeric,          -- degrees off square, e.g. 45
  add column if not exists end_miter_dir smallint,           -- 1 = "/", -1 = "\"
  add column if not exists end_miter_depth_inches numeric;   -- depth it was cut at

alter table raw_material_inventory
  drop constraint if exists raw_material_inventory_end_miter_dir_chk;
alter table raw_material_inventory
  add constraint raw_material_inventory_end_miter_dir_chk
  check (end_miter_dir is null or end_miter_dir in (1, -1));

notify pgrst, 'reload schema';

-- ===================== PART 2: check (read-only) =====================
-- Expect three rows, all OK.
select 'column ' || c as check_item,
       case when exists (
         select 1 from information_schema.columns
         where table_name = 'raw_material_inventory' and column_name = c
       ) then 'OK' else 'PROBLEM' end as result
from unnest(array['end_miter_angle', 'end_miter_dir', 'end_miter_depth_inches']) as c
union all
select 'no existing rows touched',
       case when (select count(*) from raw_material_inventory where end_miter_angle is not null) = 0
            then 'OK' else 'PROBLEM (only expected before any nest Apply - fine after)' end;
