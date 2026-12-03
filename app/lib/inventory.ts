import { createClient } from "./supabase";
import type { DropEnd } from "./nest-optimizer";

const SHAPES_MAP: Record<string, string> = {
  round_tube: "Round Tube",
  square_tube: "Square Tube",
  rectangle_tube: "Rectangle Tube",
  channel: "Channel",
  i_beam: "I-Beam",
  angle: "Angle",
  flat_bar: "Flat Bar",
};

// ============================================
// Cost layers — "highest cost still on hand"
// ============================================
// Cost is driven by stock-in layers that carry a price: purchases, opening stock,
// and manual adjustments that record a cost. Stock leaving (pulls and negative
// adjustments) depletes layers oldest-first; among same-day layers the cheaper is
// consumed first so the higher-cost stock stays longest. Drops and zero-cost
// positive adjustments add quantity but never set price. The reported cost is the
// highest cost among layers that still have quantity on hand.
export type CostLayer = { date: string; qty: number; cost: number };

// A ledger row counts as a price layer if it added stock via a purchase or
// opening entry, or via a manual adjustment that recorded a real cost.
export function isPriceLayer(entryType: string | null, qty: number, cost: number): boolean {
  if (qty <= 0) return false;
  if (entryType === "purchase" || entryType === "opening") return true;
  return entryType === "adjustment" && cost > 0;
}

export function highestCostOnHand(layers: CostLayer[], totalOut: number, fallback: number): number {
  if (layers.length === 0) return fallback;
  const sorted = [...layers].sort((a, b) => {
    const d = new Date(a.date).getTime() - new Date(b.date).getTime();
    if (d !== 0) return d;
    return a.cost - b.cost; // same day: consume the cheaper layer first
  });
  let out = totalOut;
  let maxCost = 0;
  let anyRemaining = false;
  for (const layer of sorted) {
    let remaining = layer.qty;
    if (out > 0) {
      const used = Math.min(out, remaining);
      remaining -= used;
      out -= used;
    }
    if (remaining > 0.0001) {
      anyRemaining = true;
      if (layer.cost > maxCost) maxCost = layer.cost;
    }
  }
  // If every layer is depleted (e.g. saved drops were re-pulled), fall back to
  // the most recent layer's cost so we never report $0.
  return anyRemaining ? maxCost : sorted[sorted.length - 1].cost;
}

export type AvailableRawMaterial = {
  id: string;
  shape: string;
  size: string;
  wall_thickness: string | null;
  grade: string;
  current_cost_per_foot: number;
  is_active: boolean;
  totalInStock: number;
  allocated: number;
  available: number;
  costPerFoot: number; // highest cost still on hand (see highestCostOnHand)
};

export type AvailablePurchasedPart = {
  id: string;
  name: string;
  part_number: string | null;
  category: string;
  current_cost_each: number;
  is_active: boolean;
  customer_id: string | null;
  customerName: string | null;
  totalInStock: number;
  allocated: number;
  available: number;
  costEach: number; // highest cost still on hand (see highestCostOnHand)
};

// Pull all raw materials with computed in-stock, allocated, and available quantities.
export async function getAvailableRawMaterials(): Promise<AvailableRawMaterial[]> {
  const supabase = createClient();

  const [matsRes, invRes, allocRes, nestRes] = await Promise.all([
    supabase
      .from("raw_materials")
      .select("id, shape, size, wall_thickness, grade, current_cost_per_foot, is_active")
      .order("shape")
      .order("size"),
    supabase
      .from("raw_material_inventory")
      .select("raw_material_id, stick_length_feet, quantity_sticks, cost_per_foot, purchase_date, entry_type"),
    supabase
      .from("inventory_allocations")
      .select("job_id, raw_material_id, allocated_quantity")
      .eq("item_type", "raw_material"),
    // Cutting-nest pulls/drops so each reservation can be netted against material the job
    // has already physically pulled (a finalized/cut job stops reserving stock it took).
    supabase
      .from("cutting_nest_entries")
      .select("job_id, raw_material_id, entry_type, length_feet, quantity"),
  ]);

  const mats = matsRes.data || [];
  const inv = invRes.data || [];
  const allocs = allocRes.data || [];
  const nest = nestRes.data || [];

  // Net feet each job has pulled per material (pulls minus drops), keyed job_id|material.
  const netPulledByJobMat = new Map<string, number>();
  for (const e of nest) {
    if (!e.job_id || !e.raw_material_id) continue;
    const feet = Number(e.length_feet) * Number(e.quantity);
    const key = e.job_id + "|" + e.raw_material_id;
    if (e.entry_type === "pull") netPulledByJobMat.set(key, (netPulledByJobMat.get(key) || 0) + feet);
    else if (e.entry_type === "drop") netPulledByJobMat.set(key, (netPulledByJobMat.get(key) || 0) - feet);
  }

  // Effective reservation per material = sum over jobs of max(0, reserved − already pulled).
  const effectiveAllocByMat = new Map<string, number>();
  {
    const rawAllocByJobMat = new Map<string, number>();
    for (const a of allocs) {
      if (!a.raw_material_id) continue;
      const key = (a.job_id || "") + "|" + a.raw_material_id;
      rawAllocByJobMat.set(key, (rawAllocByJobMat.get(key) || 0) + Number(a.allocated_quantity));
    }
    for (const [key, reserved] of rawAllocByJobMat) {
      const mid = key.slice(key.indexOf("|") + 1);
      const pulled = netPulledByJobMat.get(key) || 0;
      effectiveAllocByMat.set(mid, (effectiveAllocByMat.get(mid) || 0) + Math.max(0, reserved - pulled));
    }
  }

  return mats.map((m) => {
    const batches = inv.filter((b) => b.raw_material_id === m.id);
    const totalInStock = batches.reduce(
      (sum, b) => sum + Number(b.stick_length_feet) * Number(b.quantity_sticks),
      0
    );
    const allocated = effectiveAllocByMat.get(m.id) || 0;

    // Cost layers: feet added by purchases/opening stock; feet removed by pulls
    // and negative adjustments deplete them oldest-first.
    const layers: CostLayer[] = batches
      .filter((b) => isPriceLayer(b.entry_type, Number(b.stick_length_feet) * Number(b.quantity_sticks), Number(b.cost_per_foot)))
      .map((b) => ({
        date: b.purchase_date,
        qty: Number(b.stick_length_feet) * Number(b.quantity_sticks),
        cost: Number(b.cost_per_foot),
      }));
    const totalOut = batches.reduce((sum, b) => {
      const feet = Number(b.stick_length_feet) * Number(b.quantity_sticks);
      return feet < 0 ? sum + -feet : sum;
    }, 0);
    const costPerFoot = highestCostOnHand(layers, totalOut, Number(m.current_cost_per_foot));

    return {
      id: m.id,
      shape: m.shape,
      size: m.size,
      wall_thickness: m.wall_thickness,
      grade: m.grade,
      current_cost_per_foot: Number(m.current_cost_per_foot),
      is_active: m.is_active,
      totalInStock,
      allocated,
      available: totalInStock - allocated,
      costPerFoot,
    };
  });
}

// Recompute a raw material's stored catalog cost (current_cost_per_foot) to the current
// "highest cost still on hand" after any purchase / opening-stock / adjustment change, so it
// never goes stale. Costing already derives this live; this keeps the stored field in sync
// (the cutting nest stamps it on pulls and uses it for its dollar preview).
export async function recalcMaterialCost(rawMaterialId: string): Promise<void> {
  const supabase = createClient();
  const [invRes, matRes] = await Promise.all([
    supabase
      .from("raw_material_inventory")
      .select("stick_length_feet, quantity_sticks, cost_per_foot, purchase_date, entry_type")
      .eq("raw_material_id", rawMaterialId),
    supabase
      .from("raw_materials")
      .select("current_cost_per_foot")
      .eq("id", rawMaterialId)
      .single(),
  ]);
  const rows = invRes.data || [];
  const layers: CostLayer[] = rows
    .filter((b) => isPriceLayer(b.entry_type, Number(b.stick_length_feet) * Number(b.quantity_sticks), Number(b.cost_per_foot)))
    .map((b) => ({
      date: b.purchase_date,
      qty: Number(b.stick_length_feet) * Number(b.quantity_sticks),
      cost: Number(b.cost_per_foot),
    }));
  const totalOut = rows.reduce((sum, b) => {
    const feet = Number(b.stick_length_feet) * Number(b.quantity_sticks);
    return feet < 0 ? sum + -feet : sum;
  }, 0);
  const fallback = matRes.data ? Number((matRes.data as { current_cost_per_foot: number }).current_cost_per_foot) : 0;
  const cost = highestCostOnHand(layers, totalOut, fallback);
  await supabase.from("raw_materials").update({ current_cost_per_foot: cost }).eq("id", rawMaterialId);
}

// Recompute a purchased part's stored catalog cost (current_cost_each) to the current
// "highest cost still on hand" after any purchase / opening-stock / adjustment change,
// so it never goes stale. Mirrors recalcMaterialCost: costing computes this live; the
// stored field feeds the pick list display, BOM previews, and cost fallbacks.
export async function recalcPartCost(purchasedPartId: string): Promise<void> {
  const supabase = createClient();
  const [invRes, partRes] = await Promise.all([
    supabase
      .from("purchased_parts_inventory")
      .select("quantity, cost_each, purchase_date, entry_type")
      .eq("purchased_part_id", purchasedPartId),
    supabase
      .from("purchased_parts")
      .select("current_cost_each")
      .eq("id", purchasedPartId)
      .single(),
  ]);
  const rows = invRes.data || [];
  const layers: CostLayer[] = rows
    .filter((b) => isPriceLayer(b.entry_type, Number(b.quantity), Number(b.cost_each)))
    .map((b) => ({ date: b.purchase_date, qty: Number(b.quantity), cost: Number(b.cost_each) }));
  const totalOut = rows.reduce((sum, b) => {
    const q = Number(b.quantity);
    return q < 0 ? sum + -q : sum;
  }, 0);
  const fallback = partRes.data ? Number((partRes.data as { current_cost_each: number }).current_cost_each) : 0;
  const cost = highestCostOnHand(layers, totalOut, fallback);
  await supabase.from("purchased_parts").update({ current_cost_each: cost }).eq("id", purchasedPartId);
}

export async function getAvailablePurchasedParts(): Promise<AvailablePurchasedPart[]> {
  const supabase = createClient();

  const [partsRes, invRes, allocRes, custRes] = await Promise.all([
    supabase
      .from("purchased_parts")
      .select("id, name, part_number, category, current_cost_each, is_active, customer_id")
      .order("name"),
    supabase
      .from("purchased_parts_inventory")
      .select("purchased_part_id, quantity, cost_each, purchase_date, entry_type"),
    supabase
      .from("inventory_allocations")
      .select("purchased_part_id, allocated_quantity")
      .eq("item_type", "purchased_part"),
    supabase.from("customers").select("id, name"),
  ]);

  const parts = partsRes.data || [];
  const inv = invRes.data || [];
  const allocs = allocRes.data || [];
  const custMap = new Map<string, string>();
  for (const c of custRes.data || []) custMap.set(c.id, c.name);

  return parts.map((p) => {
    const batches = inv.filter((b) => b.purchased_part_id === p.id);
    const totalInStock = batches.reduce((sum, b) => sum + Number(b.quantity), 0);
    const allocated = allocs
      .filter((a) => a.purchased_part_id === p.id)
      .reduce((sum, a) => sum + Number(a.allocated_quantity), 0);

    // Cost layers: purchases/opening add stock; pulls and negative adjustments deplete oldest-first.
    const layers: CostLayer[] = batches
      .filter((b) => isPriceLayer(b.entry_type, Number(b.quantity), Number(b.cost_each)))
      .map((b) => ({ date: b.purchase_date, qty: Number(b.quantity), cost: Number(b.cost_each) }));
    const totalOut = batches.reduce((sum, b) => {
      const q = Number(b.quantity);
      return q < 0 ? sum + -q : sum;
    }, 0);
    const costEach = highestCostOnHand(layers, totalOut, Number(p.current_cost_each));

    return {
      id: p.id,
      name: p.name,
      part_number: p.part_number,
      category: p.category,
      current_cost_each: Number(p.current_cost_each),
      is_active: p.is_active,
      customer_id: p.customer_id,
      customerName: p.customer_id ? (custMap.get(p.customer_id) || null) : null,
      totalInStock,
      allocated,
      available: totalInStock - allocated,
      costEach,
    };
  });
}

// ============================================
// Fabricated (stockable sub-assembly) stock
// ============================================

export type FabricatedStockItem = {
  id: string;                 // product_template_id
  name: string;
  product_number: string | null;
  is_active: boolean;
  onHand: number;             // running sum of the ledger (signed)
  costPerUnit: number | null; // highest cost still on hand (builds + opening stock)
  reorderPoint: number | null;   // build more when onHand <= this (null = not tracked)
  reorderTarget: number | null;  // build back up to this level
  belowReorder: boolean;         // reorderPoint set and onHand at/below it
  suggestedBuild: number;        // how many to build to reach target (0 if not below)
};

// Each stockable template, with its on-hand quantity (sum of the fabricated_inventory
// ledger) and its unit cost under the "highest cost still on hand" rule: build and
// opening-stock entries are price layers; consumption depletes them oldest-first.
export async function getFabricatedStock(): Promise<FabricatedStockItem[]> {
  const supabase = createClient();

  const [tplRes, ledgerRes] = await Promise.all([
    supabase
      .from("product_templates")
      .select("id, name, product_number, is_active, reorder_point, reorder_target")
      .eq("is_stockable", true)
      .order("name"),
    supabase
      .from("fabricated_inventory")
      .select("product_template_id, quantity, cost_per_unit, source, created_at"),
  ]);

  type TplRow = { id: string; name: string; product_number: string | null; is_active: boolean; reorder_point: number | null; reorder_target: number | null };
  type LedgerRow = { product_template_id: string; quantity: number; cost_per_unit: number; source: string; created_at: string };

  const tpls = (tplRes.data || []) as unknown as TplRow[];
  const ledger = (ledgerRes.data || []) as unknown as LedgerRow[];

  return tpls.map((t) => {
    const rows = ledger.filter((l) => l.product_template_id === t.id);
    const onHand = rows.reduce((s, r) => s + Number(r.quantity), 0);
    const layers: CostLayer[] = rows
      .filter((r) => (r.source === "build" || r.source === "opening") && Number(r.quantity) > 0)
      .map((r) => ({ date: r.created_at, qty: Number(r.quantity), cost: Number(r.cost_per_unit) }));
    const totalOut = rows.reduce((s, r) => {
      const q = Number(r.quantity);
      return q < 0 ? s + -q : s;
    }, 0);
    const reorderPoint = t.reorder_point != null ? Number(t.reorder_point) : null;
    const reorderTarget = t.reorder_target != null ? Number(t.reorder_target) : null;
    const belowReorder = reorderPoint != null && onHand <= reorderPoint;
    // Build back up to the target (or just to the point if no target is set).
    const buildTo = reorderTarget != null ? reorderTarget : reorderPoint;
    const suggestedBuild = belowReorder && buildTo != null ? Math.max(0, buildTo - onHand) : 0;
    return {
      id: t.id,
      name: t.name,
      product_number: t.product_number,
      is_active: t.is_active,
      onHand,
      costPerUnit: layers.length > 0 ? highestCostOnHand(layers, totalOut, 0) : null,
      reorderPoint,
      reorderTarget,
      belowReorder,
      suggestedBuild,
    };
  });
}

// ============================================
// Job stock shortfall (stockout alert)
// ============================================

export type JobStockShortfallItem = {
  itemType: "raw_material" | "purchased_part" | "fabricated";
  id: string;        // raw_material_id, purchased_part_id, or product_template_id
  label: string;     // human-readable description
  unit: string;      // "ft" for materials, "ea" for parts and fabricated units
  required: number;  // how much this job needs (from its pick list)
  available: number; // stock on hand minus what OTHER jobs have claimed
  short: number;     // how much you still need to acquire (required - available, min 0)
};

// Compare a job's pick list against what's actually free in inventory and return
// only the items that are short. "Available" excludes this job's own allocations,
// so the number stays correct whether the job is still 'ordered' or already 'ready'.
export async function getJobStockShortfall(jobId: string): Promise<JobStockShortfallItem[]> {
  const supabase = createClient();

  // Once the cutting nest is finalized, this job is done pulling material and its need is
  // settled, so it should never report a stock shortfall. Returning an empty list hides the
  // whole "Not enough stock to complete this job" banner for it — raw materials, purchased
  // parts, and fabricated units alike (matches the finalized/complete lifecycle).
  const { data: finalizedData } = await supabase
    .from("jobs")
    .select("cutting_nest_finalized_at")
    .eq("id", jobId)
    .maybeSingle();
  const finalizedRow = finalizedData as unknown as { cutting_nest_finalized_at: string | null } | null;
  if (finalizedRow?.cutting_nest_finalized_at) {
    return [];
  }

  const [pickRes, rmInvRes, ppInvRes, fabInvRes, allocRes, nestRes, completeJobsRes] = await Promise.all([
    supabase
      .from("job_pick_list_items")
      .select("item_type, raw_material_id, purchased_part_id, product_template_id, planned_quantity, unit, raw_materials(shape, size, wall_thickness, grade), purchased_parts(name, part_number), product_templates(name, product_number)")
      .eq("job_id", jobId),
    supabase
      .from("raw_material_inventory")
      .select("raw_material_id, stick_length_feet, quantity_sticks"),
    supabase
      .from("purchased_parts_inventory")
      .select("purchased_part_id, quantity"),
    supabase
      .from("fabricated_inventory")
      .select("product_template_id, quantity"),
    // All allocations EXCEPT this job's own, so we don't count the job against itself
    supabase
      .from("inventory_allocations")
      .select("job_id, item_type, raw_material_id, purchased_part_id, product_template_id, allocated_quantity")
      .neq("job_id", jobId),
    // Cutting-nest pulls/drops for ALL jobs. A job's actual pulls reduce the reservation
    // it still needs: material this job pulled covers its own requirement, and material
    // OTHER jobs have pulled means their reservation is already satisfied from stock, so it
    // must stop blocking this job. Reading every job lets us net each reservation against
    // what that job has physically pulled.
    supabase
      .from("cutting_nest_entries")
      .select("job_id, raw_material_id, entry_type, length_feet, quantity"),
    // Jobs that are already complete keep their allocation rows until the job is invoiced
    // and archived. A finished job is no longer competing for free stock, so we must NOT
    // count its reservations against other jobs — otherwise buying more material or parts
    // can never clear another job's shortfall alert.
    supabase
      .from("jobs")
      .select("id")
      .eq("status", "complete"),
  ]);

  type PickRow = {
    item_type: string;
    raw_material_id: string | null;
    purchased_part_id: string | null;
    product_template_id: string | null;
    planned_quantity: number;
    unit: string;
    raw_materials: { shape: string; size: string; wall_thickness: string | null; grade: string } | null;
    purchased_parts: { name: string; part_number: string | null } | null;
    product_templates: { name: string; product_number: string | null } | null;
  };
  type RmInvRow = { raw_material_id: string; stick_length_feet: number; quantity_sticks: number };
  type PpInvRow = { purchased_part_id: string; quantity: number };
  type FabInvRow = { product_template_id: string; quantity: number };
  type AllocRow = { job_id: string; item_type: string; raw_material_id: string | null; purchased_part_id: string | null; product_template_id: string | null; allocated_quantity: number };
  type NestRow = { job_id: string; raw_material_id: string; entry_type: string; length_feet: number; quantity: number };
  type CompleteJobRow = { id: string };

  const pick = (pickRes.data || []) as unknown as PickRow[];
  const rmInv = (rmInvRes.data || []) as unknown as RmInvRow[];
  const ppInv = (ppInvRes.data || []) as unknown as PpInvRow[];
  const fabInv = (fabInvRes.data || []) as unknown as FabInvRow[];
  const allocs = (allocRes.data || []) as unknown as AllocRow[];
  const nest = (nestRes.data || []) as unknown as NestRow[];
  const completeJobIds = new Set(
    ((completeJobsRes.data || []) as unknown as CompleteJobRow[]).map((j) => j.id)
  );

  // Net feet each job has pulled per material (pulls minus drops returned), keyed by
  // job_id + "|" + raw_material_id. Only raw materials flow through the cutting nest.
  const netPulledByJobMat = new Map<string, number>();
  for (const e of nest) {
    if (!e.job_id || !e.raw_material_id) continue;
    const feet = Number(e.length_feet) * Number(e.quantity);
    const key = e.job_id + "|" + e.raw_material_id;
    if (e.entry_type === "pull") {
      netPulledByJobMat.set(key, (netPulledByJobMat.get(key) || 0) + feet);
    } else if (e.entry_type === "drop") {
      netPulledByJobMat.set(key, (netPulledByJobMat.get(key) || 0) - feet);
    }
  }
  // This job's own net pull per material — covers its own requirement.
  const thisJobPulled = new Map<string, number>();
  for (const [key, feet] of netPulledByJobMat) {
    const jid = key.slice(0, key.indexOf("|"));
    const mid = key.slice(key.indexOf("|") + 1);
    if (jid === jobId) thisJobPulled.set(mid, feet);
  }

  // Total stock on hand per material / part / fabricated item
  const rmStock = new Map<string, number>();
  for (const b of rmInv) {
    rmStock.set(
      b.raw_material_id,
      (rmStock.get(b.raw_material_id) || 0) + Number(b.stick_length_feet) * Number(b.quantity_sticks)
    );
  }
  const ppStock = new Map<string, number>();
  for (const b of ppInv) {
    ppStock.set(b.purchased_part_id, (ppStock.get(b.purchased_part_id) || 0) + Number(b.quantity));
  }
  const fabStock = new Map<string, number>();
  for (const b of fabInv) {
    fabStock.set(b.product_template_id, (fabStock.get(b.product_template_id) || 0) + Number(b.quantity));
  }

  // What OTHER jobs have already claimed. Parts and fabricated units are reserved at full
  // planned quantity (they never flow through the cutting nest). Raw materials are reserved
  // net of what each job has already pulled (handled after this loop), so a finalized/cut
  // job stops holding stock it has physically taken.
  const rmAlloc = new Map<string, number>();
  const ppAlloc = new Map<string, number>();
  const fabAlloc = new Map<string, number>();
  const rawAllocByJobMat = new Map<string, number>();
  for (const a of allocs) {
    // Skip reservations held by jobs that are already complete (see query above) — a
    // finished job should not block another job's stock from showing as available.
    if (completeJobIds.has(a.job_id)) continue;
    if (a.item_type === "raw_material" && a.raw_material_id) {
      // Aggregate raw reservations per job+material; netted against pulls after the loop.
      const key = a.job_id + "|" + a.raw_material_id;
      rawAllocByJobMat.set(key, (rawAllocByJobMat.get(key) || 0) + Number(a.allocated_quantity));
    } else if (a.item_type === "purchased_part" && a.purchased_part_id) {
      ppAlloc.set(a.purchased_part_id, (ppAlloc.get(a.purchased_part_id) || 0) + Number(a.allocated_quantity));
    } else if (a.item_type === "fabricated" && a.product_template_id) {
      fabAlloc.set(a.product_template_id, (fabAlloc.get(a.product_template_id) || 0) + Number(a.allocated_quantity));
    }
  }
  // A raw-material reservation only holds the stock a job hasn't pulled yet: effective claim
  // = max(0, reserved − already pulled). Once a job has pulled its material (e.g. after
  // finalizing its cutting nest), it stops competing for that material.
  for (const [key, reserved] of rawAllocByJobMat) {
    const mid = key.slice(key.indexOf("|") + 1);
    const pulled = netPulledByJobMat.get(key) || 0;
    rmAlloc.set(mid, (rmAlloc.get(mid) || 0) + Math.max(0, reserved - pulled));
  }

  function describeMaterial(m: { shape: string; size: string; wall_thickness: string | null; grade: string }) {
    const wall = m.wall_thickness ? " x " + m.wall_thickness : "";
    return (SHAPES_MAP[m.shape] || m.shape) + " " + m.size + wall + " (" + m.grade + ")";
  }

  // Aggregate this job's requirements by item (pick list is normally one row per item,
  // but we sum defensively in case of duplicates)
  const reqMap = new Map<string, JobStockShortfallItem>();
  for (const row of pick) {
    const planned = Number(row.planned_quantity);
    if (!(planned > 0)) continue;

    if (row.item_type === "raw_material" && row.raw_material_id) {
      const key = "rm:" + row.raw_material_id;
      const existing = reqMap.get(key);
      if (existing) {
        existing.required += planned;
      } else {
        reqMap.set(key, {
          itemType: "raw_material",
          id: row.raw_material_id,
          label: row.raw_materials ? describeMaterial(row.raw_materials) : "Material",
          unit: row.unit || "ft",
          required: planned,
          available: 0,
          short: 0,
        });
      }
    } else if (row.item_type === "purchased_part" && row.purchased_part_id) {
      const key = "pp:" + row.purchased_part_id;
      const existing = reqMap.get(key);
      if (existing) {
        existing.required += planned;
      } else {
        reqMap.set(key, {
          itemType: "purchased_part",
          id: row.purchased_part_id,
          label: row.purchased_parts
            ? row.purchased_parts.name + (row.purchased_parts.part_number ? " (" + row.purchased_parts.part_number + ")" : "")
            : "Part",
          unit: row.unit || "ea",
          required: planned,
          available: 0,
          short: 0,
        });
      }
    } else if (row.item_type === "fabricated" && row.product_template_id) {
      const key = "fab:" + row.product_template_id;
      const existing = reqMap.get(key);
      if (existing) {
        existing.required += planned;
      } else {
        reqMap.set(key, {
          itemType: "fabricated",
          id: row.product_template_id,
          label: row.product_templates
            ? row.product_templates.name + (row.product_templates.product_number ? " (" + row.product_templates.product_number + ")" : "")
            : "Fabricated item",
          unit: row.unit || "ea",
          required: planned,
          available: 0,
          short: 0,
        });
      }
    }
  }

  const result: JobStockShortfallItem[] = [];
  for (const item of reqMap.values()) {
    const stock =
      item.itemType === "raw_material" ? (rmStock.get(item.id) || 0)
      : item.itemType === "purchased_part" ? (ppStock.get(item.id) || 0)
      : (fabStock.get(item.id) || 0);
    const claimedByOthers =
      item.itemType === "raw_material" ? (rmAlloc.get(item.id) || 0)
      : item.itemType === "purchased_part" ? (ppAlloc.get(item.id) || 0)
      : (fabAlloc.get(item.id) || 0);
    // Material this job has already pulled is no longer free stock, but it covers the
    // job, so add it back in (raw materials only; parts/fabricated never pull a nest).
    const alreadyPulled = item.itemType === "raw_material" ? (thisJobPulled.get(item.id) || 0) : 0;
    const available = stock - claimedByOthers + alreadyPulled;
    const short = item.required - available;

    item.available = available;
    item.short = short;

    // Ignore floating-point dust (a thousandth of a foot is meaningless)
    if (short > 0.001) result.push(item);
  }

  // Materials first, then parts, then fabricated; each alphabetical by label
  const typeOrder: Record<string, number> = { raw_material: 0, purchased_part: 1, fabricated: 2 };
  result.sort((a, b) => {
    if (a.itemType !== b.itemType) return typeOrder[a.itemType] - typeOrder[b.itemType];
    return a.label.localeCompare(b.label);
  });

  return result;
}

// ============================================
// Allocation management
// ============================================

// Allocate a job's pick list quantities from inventory (called when a job is released).
// Creates allocation rows at basis 'estimated' based on the current pick list.
export async function allocateJobInventory(jobId: string, companyId: string): Promise<void> {
  const supabase = createClient();

  // Don't double-allocate: clear any existing allocations for this job first
  await supabase.from("inventory_allocations").delete().eq("job_id", jobId);

  // Read the job's pick list
  const { data: pickList } = await supabase
    .from("job_pick_list_items")
    .select("item_type, raw_material_id, purchased_part_id, product_template_id, planned_quantity, unit")
    .eq("job_id", jobId);

  if (!pickList || pickList.length === 0) return;

  // Soft reservations for every line — raw materials, purchased parts, AND
  // fabricated sub-assemblies. Fabricated units reserve against fabricated stock
  // exactly like purchased parts reserve against parts stock: the ledger itself
  // isn't decremented here, only held by the allocation.
  const rows = pickList
    .filter((item) => Number(item.planned_quantity) > 0 && item.item_type !== "custom")
    .map((item) => ({
      company_id: companyId,
      job_id: jobId,
      item_type: item.item_type,
      raw_material_id: item.raw_material_id,
      purchased_part_id: item.purchased_part_id,
      product_template_id: item.product_template_id,
      allocated_quantity: Number(item.planned_quantity),
      unit: item.unit,
      basis: "estimated" as const,
    }));

  if (rows.length > 0) {
    await supabase.from("inventory_allocations").insert(rows);
  }
}

// Release (delete) all allocations for a job (called when a job goes back to quoted or is cancelled).
export async function releaseJobInventory(jobId: string): Promise<void> {
  const supabase = createClient();
  await supabase.from("inventory_allocations").delete().eq("job_id", jobId);
}

// Re-sync a job's ESTIMATED reservations with its current pick list (called after
// the pick list changes: a quantity rescale, or a line edited/added/removed).
// Rules:
//  - Rows at basis 'estimated' follow the pick list's planned quantities.
//  - Rows at basis 'actual' (finalized nest consumption, floor-logged extra parts)
//    are never touched -- they reflect what physically happened.
//  - Pick items with no reservation row yet (lines added after release) get a
//    fresh 'estimated' row; estimated rows whose pick line is gone are deleted.
// No-op unless the job is in a status that holds reservations (ready or later);
// the release/consume flows own creation and deletion everywhere else.
export async function syncEstimatedJobAllocations(jobId: string): Promise<void> {
  const supabase = createClient();

  const { data: jobData } = await supabase.from("jobs").select("company_id, status").eq("id", jobId).single();
  const job = jobData as { company_id: string; status: string } | null;
  if (!job || !["ready", "in_progress", "complete"].includes(job.status)) return;

  const [pickRes, allocRes] = await Promise.all([
    supabase
      .from("job_pick_list_items")
      .select("item_type, raw_material_id, purchased_part_id, product_template_id, planned_quantity, unit")
      .eq("job_id", jobId),
    supabase
      .from("inventory_allocations")
      .select("id, item_type, raw_material_id, purchased_part_id, product_template_id, allocated_quantity, basis")
      .eq("job_id", jobId),
  ]);

  type ItemKeyFields = { item_type: string; raw_material_id: string | null; purchased_part_id: string | null; product_template_id: string | null };
  type PickRow = ItemKeyFields & { planned_quantity: number; unit: string };
  type AllocRow = ItemKeyFields & { id: string; allocated_quantity: number; basis: string };
  const pick = (pickRes.data || []) as unknown as PickRow[];
  const allocs = (allocRes.data || []) as unknown as AllocRow[];

  const keyOf = (r: ItemKeyFields) => r.item_type + "|" + (r.raw_material_id || r.purchased_part_id || r.product_template_id || "");

  // Planned totals per item (summed in case the same item is on multiple lines).
  // Custom one-offs never reserve inventory.
  const planned = new Map<string, { qty: number; unit: string }>();
  for (const row of pick) {
    if (row.item_type === "custom") continue;
    const qty = Number(row.planned_quantity);
    if (!(qty > 0)) continue;
    const key = keyOf(row);
    const prev = planned.get(key);
    planned.set(key, { qty: (prev ? prev.qty : 0) + qty, unit: row.unit });
  }

  // Items that already have a reservation row at any basis -- never insert a duplicate.
  const existingKeys = new Set<string>(allocs.map(keyOf));

  // Estimated rows follow the plan; duplicates and orphans are removed.
  const syncedKeys = new Set<string>();
  for (const alloc of allocs) {
    if (alloc.basis !== "estimated") continue;
    const key = keyOf(alloc);
    const target = planned.get(key);
    if (!target || syncedKeys.has(key)) {
      await supabase.from("inventory_allocations").delete().eq("id", alloc.id);
      continue;
    }
    syncedKeys.add(key);
    if (Number(alloc.allocated_quantity) !== target.qty) {
      await supabase.from("inventory_allocations").update({ allocated_quantity: target.qty }).eq("id", alloc.id);
    }
  }

  // Pick items with no reservation at all (lines added after release) get one.
  for (const [key, target] of planned.entries()) {
    if (existingKeys.has(key)) continue;
    const sep = key.indexOf("|");
    const itemType = key.slice(0, sep);
    const itemId = key.slice(sep + 1);
    await supabase.from("inventory_allocations").insert({
      company_id: job.company_id,
      job_id: jobId,
      item_type: itemType,
      raw_material_id: itemType === "raw_material" ? itemId : null,
      purchased_part_id: itemType === "purchased_part" ? itemId : null,
      product_template_id: itemType === "fabricated" ? itemId : null,
      allocated_quantity: target.qty,
      unit: target.unit,
      basis: "estimated",
    });
  }
}

// Consume a job's purchased parts and fabricated stock when it is invoiced.
// Parts and fabricated units are only soft-reserved while a job is active
// (nothing decrements their ledgers), so without this step the stock would
// "come back" the moment the job and its allocations are deleted. Raw material
// is NOT touched here: cutting-nest pulls already wrote real ledger rows.
export async function consumeJobInventoryOnInvoice(jobId: string, companyId: string, jobNumber: string): Promise<void> {
  const supabase = createClient();
  const today = new Date().toISOString().slice(0, 10);

  const { data: pickData } = await supabase
    .from("job_pick_list_items")
    .select("item_type, purchased_part_id, product_template_id, actual_quantity, planned_quantity, purchased_parts(current_cost_each)")
    .eq("job_id", jobId);
  type PickRow = {
    item_type: string;
    purchased_part_id: string | null;
    product_template_id: string | null;
    actual_quantity: number;
    planned_quantity: number;
    purchased_parts: { current_cost_each: number } | null;
  };
  const pick = (pickData || []) as unknown as PickRow[];

  // Purchased parts: deduct the actual picked quantity (the same number the
  // frozen cost report bills), priced at the live highest-cost-still-on-hand
  // (same rule the cost report uses; the stored catalog cost could lag behind).
  const partPick = pick.filter((p) => p.item_type === "purchased_part" && p.purchased_part_id && Number(p.actual_quantity) > 0);
  if (partPick.length > 0) {
    const partIds = [...new Set(partPick.map((p) => p.purchased_part_id as string))];
    const { data: partLedgerData } = await supabase
      .from("purchased_parts_inventory")
      .select("purchased_part_id, quantity, cost_each, purchase_date, entry_type")
      .in("purchased_part_id", partIds);
    type PartLedgerRow = { purchased_part_id: string; quantity: number; cost_each: number; purchase_date: string; entry_type: string | null };
    const partLedger = (partLedgerData || []) as unknown as PartLedgerRow[];

    const partRows = partPick.map((p) => {
      const rows = partLedger.filter((r) => r.purchased_part_id === p.purchased_part_id);
      const layers: CostLayer[] = rows
        .filter((r) => isPriceLayer(r.entry_type, Number(r.quantity), Number(r.cost_each)))
        .map((r) => ({ date: r.purchase_date, qty: Number(r.quantity), cost: Number(r.cost_each) }));
      const totalOut = rows.reduce((s, r) => {
        const q = Number(r.quantity);
        return q < 0 ? s + -q : s;
      }, 0);
      return {
        company_id: companyId,
        purchased_part_id: p.purchased_part_id,
        supplier_id: null,
        quantity: -Number(p.actual_quantity),
        cost_each: highestCostOnHand(layers, totalOut, Number(p.purchased_parts?.current_cost_each || 0)),
        purchase_date: today,
        notes: "Used on job " + jobNumber,
        entry_type: "pull",
      };
    });
    const { error } = await supabase.from("purchased_parts_inventory").insert(partRows);
    if (error) throw new Error("Failed to deduct parts stock: " + error.message);
    // The pulls changed what's on hand, so refresh each part's stored catalog cost.
    for (const pid of partIds) {
      await recalcPartCost(pid);
    }
  }

  // Fabricated sub-assemblies: deduct at the planned quantity (they are pulled
  // at release; no cutting-nest actual applies -- matches the cost report),
  // priced at the current highest-cost-still-on-hand for each template.
  const fabPick = pick.filter((p) => p.item_type === "fabricated" && p.product_template_id && Number(p.planned_quantity) > 0);
  if (fabPick.length > 0) {
    const { data: ledgerData } = await supabase
      .from("fabricated_inventory")
      .select("product_template_id, quantity, cost_per_unit, source, created_at")
      .in("product_template_id", fabPick.map((p) => p.product_template_id as string));
    type LedgerRow = { product_template_id: string; quantity: number; cost_per_unit: number; source: string; created_at: string };
    const ledger = (ledgerData || []) as unknown as LedgerRow[];

    const fabRows = fabPick.map((p) => {
      const rows = ledger.filter((l) => l.product_template_id === p.product_template_id);
      const layers: CostLayer[] = rows
        .filter((r) => (r.source === "build" || r.source === "opening") && Number(r.quantity) > 0)
        .map((r) => ({ date: r.created_at, qty: Number(r.quantity), cost: Number(r.cost_per_unit) }));
      const totalOut = rows.reduce((s, r) => {
        const q = Number(r.quantity);
        return q < 0 ? s + -q : s;
      }, 0);
      return {
        company_id: companyId,
        product_template_id: p.product_template_id,
        quantity: -Number(p.planned_quantity),
        cost_per_unit: highestCostOnHand(layers, totalOut, 0),
        source: "consumption",
        source_job_id: null,
        notes: "Used on job " + jobNumber,
      };
    });
    const { error } = await supabase.from("fabricated_inventory").insert(fabRows);
    if (error) throw new Error("Failed to deduct fabricated stock: " + error.message);
  }
}
// ============================================
// Cutting nest stick pulls and drops
// ============================================

// Available lengths in stock for a material: each distinct length and how many sticks.
export async function getAvailableLengths(rawMaterialId: string): Promise<{ length: number; sticks: number }[]> {
  const supabase = createClient();
  const { data } = await supabase
    .from("raw_material_inventory")
    .select("stick_length_feet, quantity_sticks")
    .eq("raw_material_id", rawMaterialId);

  const map = new Map<number, number>();
  for (const b of data || []) {
    const len = Number(b.stick_length_feet);
    map.set(len, (map.get(len) || 0) + Number(b.quantity_sticks));
  }
  return Array.from(map.entries())
    .map(([length, sticks]) => ({ length, sticks }))
    .filter((g) => g.sticks > 0)
    .sort((a, b) => b.length - a.length);
}

/**
 * Drops on the rack that have a mitered end (DROP-MITER-END), per length.
 *
 * Inventory still nets sticks BY LENGTH; this only says how many of the sticks
 * at a length are mitered drops. Rows carry the miter in end_miter_angle /
 * end_miter_dir / end_miter_depth_inches - a nest's saved drop writes them, and
 * the nest's pull of that drop writes the same values so the two net out.
 *
 * Untagged rows (purchases, hand-saved drops, manual pulls) net among
 * themselves first. Only when untagged pulls outnumber untagged stock at a
 * length do they eat into the mitered drops there. And never more mitered
 * drops than the length has sticks.
 *
 * Before the columns exist, or on any read error, this returns nothing and
 * every drop counts as square - exactly the old behaviour.
 */
export type MiteredDrop = { length: number; end: DropEnd; sticks: number };

export async function getMiteredDrops(rawMaterialId: string): Promise<MiteredDrop[]> {
  const supabase = createClient();
  const { data, error } = await supabase
    .from("raw_material_inventory")
    .select("stick_length_feet, quantity_sticks, end_miter_angle, end_miter_dir, end_miter_depth_inches")
    .eq("raw_material_id", rawMaterialId);
  if (error || !data) return [];

  type Row = {
    stick_length_feet: number | string;
    quantity_sticks: number | string;
    end_miter_angle: number | string | null;
    end_miter_dir: number | string | null;
    end_miter_depth_inches: number | string | null;
  };
  type Group = { net: number; plain: number; ends: Map<string, { end: DropEnd; sticks: number }> };
  const groups = new Map<number, Group>();
  for (const r of data as unknown as Row[]) {
    const len = Number(r.stick_length_feet);
    const q = Number(r.quantity_sticks) || 0;
    let g = groups.get(len);
    if (!g) {
      g = { net: 0, plain: 0, ends: new Map() };
      groups.set(len, g);
    }
    g.net += q;
    const angle = Number(r.end_miter_angle) || 0;
    const depth = Number(r.end_miter_depth_inches) || 0;
    if (angle > 0 && depth > 0) {
      const end: DropEnd = { angle, dir: Number(r.end_miter_dir) === -1 ? -1 : 1, depth };
      const key = angle.toFixed(2) + "|" + end.dir + "|" + depth.toFixed(3);
      const e = g.ends.get(key);
      if (e) e.sticks += q;
      else g.ends.set(key, { end, sticks: q });
    } else {
      g.plain += q;
    }
  }

  const out: MiteredDrop[] = [];
  for (const [length, g] of groups) {
    let short = Math.max(0, -g.plain);
    let room = Math.max(0, g.net);
    const tagged = Array.from(g.ends.values())
      .filter((e) => e.sticks > 0)
      .sort((a, b) => b.sticks - a.sticks);
    for (const e of tagged) {
      let n = e.sticks;
      const eat = Math.min(n, short);
      n -= eat;
      short -= eat;
      n = Math.min(n, room);
      room -= n;
      if (n > 0) out.push({ length, end: e.end, sticks: n });
    }
  }
  return out;
}

/** The inventory columns for a drop's mitered end, or nothing for a square one. */
function endColumns(end?: DropEnd | null) {
  if (!end || !(end.angle > 0) || !(end.depth > 0)) return {};
  return {
    end_miter_angle: end.angle,
    end_miter_dir: end.dir === -1 ? -1 : 1,
    end_miter_depth_inches: end.depth,
  };
}

// Pull sticks of a given length from inventory (inserts a negative-quantity batch) and logs the cutting nest entry.
export async function pullSticks(params: {
  companyId: string;
  jobId: string;
  rawMaterialId: string;
  length: number;
  quantity: number;
  costPerFoot: number;
  /** Pulling drops that have this mitered end - tags the pull so it nets against them. */
  end?: DropEnd;
}): Promise<void> {
  const supabase = createClient();
  const { companyId, jobId, rawMaterialId, length, quantity, costPerFoot, end } = params;

  // Deplete inventory with a negative batch at this length
  const { data: pullInv } = await supabase
    .from("raw_material_inventory")
    .insert({
      company_id: companyId,
      raw_material_id: rawMaterialId,
      supplier_id: null,
      stick_length_feet: length,
      quantity_sticks: -quantity,
      cost_per_foot: costPerFoot,
      purchase_date: new Date().toISOString().slice(0, 10),
      source_note: "Pulled for cutting nest",
      source_job_id: jobId,
      notes: "Sticks pulled for job cutting nest",
      entry_type: "pull",
      ...endColumns(end),
    })
    .select("id")
    .single();

  // Log the pull entry, linked to the inventory row it created so an undo can delete it
  await supabase.from("cutting_nest_entries").insert({
    company_id: companyId,
    job_id: jobId,
    raw_material_id: rawMaterialId,
    entry_type: "pull",
    length_feet: length,
    quantity,
    cost_per_foot: costPerFoot,
    created_inventory_id: pullInv?.id || null,
  });
}

// Save a drop back to inventory and log the cutting nest entry (linked so it can be reversed).
export async function saveDrop(params: {
  companyId: string;
  jobId: string;
  rawMaterialId: string;
  length: number;
  quantity: number;
  costPerFoot: number;
  jobNumber: string;
  /** The drop's mitered end, when a nest knows it. Length stays the SHORT point. */
  end?: DropEnd;
}): Promise<void> {
  const supabase = createClient();
  const { companyId, jobId, rawMaterialId, length, quantity, costPerFoot, jobNumber, end } = params;

  // Add the drop back into inventory
  const { data: inv } = await supabase
    .from("raw_material_inventory")
    .insert({
      company_id: companyId,
      raw_material_id: rawMaterialId,
      supplier_id: null,
      stick_length_feet: length,
      quantity_sticks: quantity,
      cost_per_foot: costPerFoot,
      purchase_date: new Date().toISOString().slice(0, 10),
      source_note: "Drop from job " + jobNumber,
      source_job_id: jobId,
      notes: "Saved remnant from cutting nest",
      entry_type: "drop",
      ...endColumns(end),
    })
    .select("id")
    .single();

  // Log the drop entry, linked to the inventory row it created
  await supabase.from("cutting_nest_entries").insert({
    company_id: companyId,
    job_id: jobId,
    raw_material_id: rawMaterialId,
    entry_type: "drop",
    length_feet: length,
    quantity,
    cost_per_foot: costPerFoot,
    created_inventory_id: inv?.id || null,
  });
}

// Reverse a cutting nest entry: undo its inventory effect and delete the log row.
export async function reverseCuttingNestEntry(entry: {
  id: string;
  entry_type: string;
  raw_material_id: string;
  length_feet: number;
  quantity: number;
  cost_per_foot: number;
  created_inventory_id: string | null;
  company_id: string;
  job_id: string;
}): Promise<void> {
  const supabase = createClient();

  if (entry.entry_type === "pull") {
    // Undo a pull by DELETING the negative inventory row it created, so the transaction
    // disappears entirely rather than leaving a compensating "reversal" row in history.
    if (entry.created_inventory_id) {
      await supabase.from("raw_material_inventory").delete().eq("id", entry.created_inventory_id);
    } else {
      // Legacy pulls logged before we linked the inventory row: find the matching
      // negative pull batch for this job/material/length and delete one of them.
      const { data: match } = await supabase
        .from("raw_material_inventory")
        .select("id")
        .eq("source_job_id", entry.job_id)
        .eq("raw_material_id", entry.raw_material_id)
        .eq("stick_length_feet", entry.length_feet)
        .eq("quantity_sticks", -entry.quantity)
        .eq("entry_type", "pull")
        .limit(1)
        .maybeSingle();
      if (match?.id) {
        await supabase.from("raw_material_inventory").delete().eq("id", (match as { id: string }).id);
      } else {
        // Last resort (original row not found): add the sticks back so stock is never lost.
        await supabase.from("raw_material_inventory").insert({
          company_id: entry.company_id,
          raw_material_id: entry.raw_material_id,
          supplier_id: null,
          stick_length_feet: entry.length_feet,
          quantity_sticks: entry.quantity,
          cost_per_foot: entry.cost_per_foot,
          purchase_date: new Date().toISOString().slice(0, 10),
          source_note: "Reversed pull",
          source_job_id: entry.job_id,
          notes: "Reversed a cutting nest stick pull",
          entry_type: "reversal",
        });
      }
    }
  } else if (entry.entry_type === "drop") {
    // Reverse a saved drop by removing the inventory it created (if still present)
    if (entry.created_inventory_id) {
      await supabase.from("raw_material_inventory").delete().eq("id", entry.created_inventory_id);
    } else {
      // Fallback: insert a negative batch to cancel it out
      await supabase.from("raw_material_inventory").insert({
        company_id: entry.company_id,
        raw_material_id: entry.raw_material_id,
        supplier_id: null,
        stick_length_feet: entry.length_feet,
        quantity_sticks: -entry.quantity,
        cost_per_foot: entry.cost_per_foot,
        purchase_date: new Date().toISOString().slice(0, 10),
        source_note: "Reversed drop",
        source_job_id: entry.job_id,
        notes: "Reversed a saved drop",
        entry_type: "reversal",
      });
    }
  }

  // Delete the log entry
  await supabase.from("cutting_nest_entries").delete().eq("id", entry.id);
}

// ============================================
// Job cost report
// ============================================

export type JobCostReport = {
  units: number;
  laborMinutes: number;
  laborHours: number;
  laborCost: number;
  materialActualCost: number;
  partsActualCost: number;
  fabricatedActualCost: number;
  scrapCost: number;
  totalActualCost: number;
  costPerUnit: number;
  // Estimate
  estimateMaterialCost: number;
  estimatePartsCost: number;
  estimateFabricatedCost: number;
  estimateLaborCost: number;
  totalEstimate: number;
  // Suggested retail
  suggestedMaterial: number;
  suggestedParts: number;
  suggestedFabricated: number;
  suggestedLabor: number;
  suggestedRetailTotal: number;
  suggestedRetailPerUnit: number;
  // Your retail
  retailPerUnit: number;
  retailTotal: number;
  // Margins
  netProfitTotal: number;
  netProfitPerUnit: number;
  marginPercent: number;
  // Settings used
  burdenRate: number;
  shopLaborRate: number;
  markupPercent: number;
};

export async function getJobCostReport(jobId: string): Promise<JobCostReport> {
  const supabase = createClient();

  // Company settings
  const { data: { user } } = await supabase.auth.getUser();
  let burdenRate = 0, shopLaborRate = 0, markupPercent = 0, companyId: string | null = null;
  if (user) {
    const { data: profile } = await supabase.from("profiles").select("company_id").eq("id", user.id).single();
    companyId = profile?.company_id || null;
    if (companyId) {
      const { data: company } = await supabase
        .from("companies")
        .select("burden_rate_per_hour, shop_labor_rate_per_hour, material_markup_percent")
        .eq("id", companyId)
        .single();
      burdenRate = Number(company?.burden_rate_per_hour || 0);
      shopLaborRate = Number(company?.shop_labor_rate_per_hour || 0);
      markupPercent = Number(company?.material_markup_percent || 0);
    }
  }

  // Per-customer labor rate override for the suggested retail price.
  // If the job's customer has a rate set, it replaces the shop rate; otherwise the shop rate is used.
  let effectiveLaborRate = shopLaborRate;
  const { data: jobCustRow } = await supabase.from("jobs").select("customer_id").eq("id", jobId).single();
  const custIdForRate = (jobCustRow as { customer_id: string | null } | null)?.customer_id || null;
  if (custIdForRate) {
    const { data: custRate } = await supabase.from("customers").select("labor_rate_per_hour").eq("id", custIdForRate).single();
    const rate = (custRate as { labor_rate_per_hour: number | null } | null)?.labor_rate_per_hour;
    if (rate != null) effectiveLaborRate = Number(rate);
  }

  const [liRes, pickRes, timeRes, varRes, tasksRes, rmInvRes, ppInvRes, fabInvRes] = await Promise.all([
    supabase.from("job_line_items").select("quantity, product_template_id, unit_price, product_templates(retail_price_per_unit)").eq("job_id", jobId),
    supabase
      .from("job_pick_list_items")
      .select("item_type, planned_quantity, actual_quantity, raw_material_id, purchased_part_id, product_template_id, custom_category, custom_unit_cost, raw_materials(current_cost_per_foot), purchased_parts(current_cost_each)")
      .eq("job_id", jobId),
    supabase.from("time_entries").select("started_at, ended_at").eq("job_id", jobId),
    supabase
      .from("job_material_variances")
      .select("item_type, extra_quantity, raw_material_id, purchased_part_id, raw_materials(current_cost_per_foot), purchased_parts(current_cost_each)")
      .eq("job_id", jobId),
    supabase.from("job_tasks").select("estimated_minutes_total").eq("job_id", jobId),
    supabase.from("raw_material_inventory").select("raw_material_id, stick_length_feet, quantity_sticks, cost_per_foot, purchase_date, entry_type"),
    supabase.from("purchased_parts_inventory").select("purchased_part_id, quantity, cost_each, purchase_date, entry_type"),
    supabase.from("fabricated_inventory").select("product_template_id, quantity, cost_per_unit, source, created_at"),
  ]);

  type LiRow = { quantity: number; product_template_id: string | null; unit_price: number | null; product_templates: { retail_price_per_unit: number } | null };
  type PickRow = {
    item_type: string;
    planned_quantity: number;
    actual_quantity: number;
    raw_material_id: string | null;
    purchased_part_id: string | null;
    product_template_id: string | null;
    custom_category: string | null;
    custom_unit_cost: number | null;
    raw_materials: { current_cost_per_foot: number } | null;
    purchased_parts: { current_cost_each: number } | null;
  };
  type TimeRow = { started_at: string; ended_at: string | null };
  type VarRow = {
    item_type: string;
    extra_quantity: number;
    raw_material_id: string | null;
    purchased_part_id: string | null;
    raw_materials: { current_cost_per_foot: number } | null;
    purchased_parts: { current_cost_each: number } | null;
  };
  type TaskRow = { estimated_minutes_total: number };
  type RmInvRow = { raw_material_id: string; stick_length_feet: number; quantity_sticks: number; cost_per_foot: number; purchase_date: string; entry_type: string | null };
  type PpInvRow = { purchased_part_id: string; quantity: number; cost_each: number; purchase_date: string; entry_type: string | null };
  type FabInvRow = { product_template_id: string; quantity: number; cost_per_unit: number; source: string; created_at: string };

  const lineItems = (liRes.data || []) as unknown as LiRow[];
  const pick = (pickRes.data || []) as unknown as PickRow[];
  const times = (timeRes.data || []) as unknown as TimeRow[];
  const variances = (varRes.data || []) as unknown as VarRow[];
  const tasks = (tasksRes.data || []) as unknown as TaskRow[];
  const rmInv = (rmInvRes.data || []) as unknown as RmInvRow[];
  const ppInv = (ppInvRes.data || []) as unknown as PpInvRow[];
  const fabInv = (fabInvRes.data || []) as unknown as FabInvRow[];

  // Per-item unit cost under the "highest cost still on hand" rule.
  function rawCost(rawMaterialId: string | null, fallback: number): number {
    if (!rawMaterialId) return fallback;
    const rows = rmInv.filter((r) => r.raw_material_id === rawMaterialId);
    if (rows.length === 0) return fallback;
    const layers: CostLayer[] = rows
      .filter((r) => isPriceLayer(r.entry_type, Number(r.stick_length_feet) * Number(r.quantity_sticks), Number(r.cost_per_foot)))
      .map((r) => ({ date: r.purchase_date, qty: Number(r.stick_length_feet) * Number(r.quantity_sticks), cost: Number(r.cost_per_foot) }));
    const out = rows.reduce((s, r) => {
      const f = Number(r.stick_length_feet) * Number(r.quantity_sticks);
      return f < 0 ? s + -f : s;
    }, 0);
    return highestCostOnHand(layers, out, fallback);
  }
  function partCost(purchasedPartId: string | null, fallback: number): number {
    if (!purchasedPartId) return fallback;
    const rows = ppInv.filter((r) => r.purchased_part_id === purchasedPartId);
    if (rows.length === 0) return fallback;
    const layers: CostLayer[] = rows
      .filter((r) => isPriceLayer(r.entry_type, Number(r.quantity), Number(r.cost_each)))
      .map((r) => ({ date: r.purchase_date, qty: Number(r.quantity), cost: Number(r.cost_each) }));
    const out = rows.reduce((s, r) => {
      const q = Number(r.quantity);
      return q < 0 ? s + -q : s;
    }, 0);
    return highestCostOnHand(layers, out, fallback);
  }
  // Per-unit cost of a fabricated sub-assembly under the same rule: build and
  // opening rows are price layers; consumption depletes them oldest-first.
  function fabCost(productTemplateId: string | null): number {
    if (!productTemplateId) return 0;
    const rows = fabInv.filter((r) => r.product_template_id === productTemplateId);
    const layers: CostLayer[] = rows
      .filter((r) => (r.source === "build" || r.source === "opening") && Number(r.quantity) > 0)
      .map((r) => ({ date: r.created_at, qty: Number(r.quantity), cost: Number(r.cost_per_unit) }));
    if (layers.length === 0) return 0;
    const out = rows.reduce((s, r) => {
      const q = Number(r.quantity);
      return q < 0 ? s + -q : s;
    }, 0);
    return highestCostOnHand(layers, out, 0);
  }

  const units = lineItems.reduce((s, li) => s + Number(li.quantity), 0);

  // Labor: sum completed time entries (open ones counted to now)
  const nowMs = Date.now();
  const laborMinutes = times.reduce((sum, t) => {
    const end = t.ended_at ? new Date(t.ended_at).getTime() : nowMs;
    return sum + Math.max(0, (end - new Date(t.started_at).getTime()) / 60000);
  }, 0);
  const laborHours = laborMinutes / 60;
  const laborCost = laborHours * burdenRate;

  // Material, parts, and fabricated-stock actual cost
  let materialActualCost = 0;
  let partsActualCost = 0;
  let fabricatedActualCost = 0;
  let estimateMaterialCost = 0;
  let estimatePartsCost = 0;
  let estimateFabricatedCost = 0;
  for (const p of pick) {
    if (p.item_type === "raw_material") {
      const cost = rawCost(p.raw_material_id, Number(p.raw_materials?.current_cost_per_foot || 0));
      materialActualCost += Number(p.actual_quantity) * cost;
      estimateMaterialCost += Number(p.planned_quantity) * cost;
    } else if (p.item_type === "fabricated") {
      // Fabricated units are pulled at the planned quantity at release (no
      // cutting-nest "actual" applies), so planned drives both estimate and actual.
      const cost = fabCost(p.product_template_id);
      fabricatedActualCost += Number(p.planned_quantity) * cost;
      estimateFabricatedCost += Number(p.planned_quantity) * cost;
    } else if (p.item_type === "custom") {
      // One-off (non-inventory) cost: use the typed unit cost. Category decides
      // whether it lands in the material or the parts bucket on the Cost tab.
      const cost = Number(p.custom_unit_cost || 0);
      if (p.custom_category === "material") {
        materialActualCost += Number(p.actual_quantity) * cost;
        estimateMaterialCost += Number(p.planned_quantity) * cost;
      } else {
        partsActualCost += Number(p.actual_quantity) * cost;
        estimatePartsCost += Number(p.planned_quantity) * cost;
      }
    } else {
      const cost = partCost(p.purchased_part_id, Number(p.purchased_parts?.current_cost_each || 0));
      partsActualCost += Number(p.actual_quantity) * cost;
      estimatePartsCost += Number(p.planned_quantity) * cost;
    }
  }

  // Scrap cost (informational; already inside actuals)
  let scrapCost = 0;
  for (const v of variances) {
    if (v.item_type === "raw_material") {
      scrapCost += Number(v.extra_quantity) * rawCost(v.raw_material_id, Number(v.raw_materials?.current_cost_per_foot || 0));
    } else {
      scrapCost += Number(v.extra_quantity) * partCost(v.purchased_part_id, Number(v.purchased_parts?.current_cost_each || 0));
    }
  }

  const totalActualCost = laborCost + materialActualCost + partsActualCost + fabricatedActualCost;
  const costPerUnit = units > 0 ? totalActualCost / units : 0;

  // Estimate labor from template task estimates
  const estimateLaborMinutes = tasks.reduce((s, t) => s + Number(t.estimated_minutes_total), 0);
  const estimateLaborCost = (estimateLaborMinutes / 60) * burdenRate;
  const totalEstimate = estimateMaterialCost + estimatePartsCost + estimateFabricatedCost + estimateLaborCost;

  // Suggested retail: estimated material/parts/fabricated with markup + actual labor at shop rate (no scrap)
  const markupMult = 1 + markupPercent / 100;
  const suggestedMaterial = estimateMaterialCost * markupMult;
  const suggestedParts = estimatePartsCost * markupMult;
  const suggestedFabricated = estimateFabricatedCost * markupMult;
  const suggestedLabor = laborHours * effectiveLaborRate;
  const suggestedRetailTotal = suggestedMaterial + suggestedParts + suggestedFabricated + suggestedLabor;
  const suggestedRetailPerUnit = units > 0 ? suggestedRetailTotal / units : 0;

  // Your retail (from product template, summed across line items)
  // Retail per unit: the price typed on this job's product line wins, so two
  // variations on one job can be priced differently. Blank falls back to the
  // product template's catalog price (and a custom job only ever has its own price).
  const retailTotal = lineItems.reduce((s, li) => {
    const perUnit = li.unit_price != null
      ? Number(li.unit_price)
      : Number(li.product_templates?.retail_price_per_unit || 0);
    return s + perUnit * Number(li.quantity);
  }, 0);
  const retailPerUnit = units > 0 ? retailTotal / units : 0;

  // Net profit based on YOUR retail
  const netProfitTotal = retailTotal - totalActualCost;
  const netProfitPerUnit = units > 0 ? netProfitTotal / units : 0;
  const marginPercent = retailTotal > 0 ? (netProfitTotal / retailTotal) * 100 : 0;

  return {
    units,
    laborMinutes,
    laborHours,
    laborCost,
    materialActualCost,
    partsActualCost,
    fabricatedActualCost,
    scrapCost,
    totalActualCost,
    costPerUnit,
    estimateMaterialCost,
    estimatePartsCost,
    estimateFabricatedCost,
    estimateLaborCost,
    totalEstimate,
    suggestedMaterial,
    suggestedParts,
    suggestedFabricated,
    suggestedLabor,
    suggestedRetailTotal,
    suggestedRetailPerUnit,
    retailPerUnit,
    retailTotal,
    netProfitTotal,
    netProfitPerUnit,
    marginPercent,
    burdenRate,
    shopLaborRate: effectiveLaborRate,
    markupPercent,
  };
}
// ============================================
// Build-order output cost split (shared-nest builds)
// ============================================

export type BuildOutputCost = {
  templateId: string;
  name: string;
  quantity: number;
  estCostPerUnit: number; // estimated bill-of-materials cost per unit (material + parts + fabricated children)
  costPerUnit: number;    // actual job cost allocated to this output, per unit
  totalCost: number;      // costPerUnit * quantity
};

// Split a build order's total ACTUAL cost (material + parts + labor, from
// getJobCostReport) across the items it produces, in proportion to each item's
// estimated bill-of-materials cost (BOM cost per unit x quantity), valued under the
// same "highest cost still on hand" rule used everywhere else.
//
// Outputs come from the build_outputs table (one row per item a shared-nest build
// produces). A plain single-output build that predates build_outputs has no rows, so
// we fall back to jobs.build_template_id / jobs.build_quantity and return one output.
//
// If no BOM cost can be determined (totalWeight is 0), the cost is split evenly per
// unit so nothing is ever stocked at $0 by surprise.
export async function getBuildOutputsCostSplit(jobId: string): Promise<BuildOutputCost[]> {
  const supabase = createClient();

  // 1) Determine the outputs (build_outputs rows, else the single build fields).
  const { data: jobRow } = await supabase
    .from("jobs")
    .select("build_template_id, build_quantity")
    .eq("id", jobId)
    .single();
  const { data: boData } = await supabase
    .from("build_outputs")
    .select("product_template_id, quantity")
    .eq("job_id", jobId);

  type BoRow = { product_template_id: string; quantity: number };
  const bo = (boData || []) as unknown as BoRow[];
  const jr = jobRow as { build_template_id: string | null; build_quantity: number | null } | null;

  let outputs: { templateId: string; quantity: number }[] = [];
  if (bo.length > 0) {
    outputs = bo.map((r) => ({ templateId: r.product_template_id, quantity: Number(r.quantity) }));
  } else if (jr?.build_template_id && jr?.build_quantity != null) {
    outputs = [{ templateId: jr.build_template_id, quantity: Number(jr.build_quantity) }];
  }
  if (outputs.length === 0) return [];

  // 2) Walk every output's sub-assembly tree so we can value its full BOM.
  const allTemplateIds = new Set<string>();
  const queue = [...new Set(outputs.map((o) => o.templateId))];
  while (queue.length > 0) {
    const tid = queue.shift()!;
    if (allTemplateIds.has(tid)) continue;
    allTemplateIds.add(tid);
    const { data } = await supabase
      .from("product_template_sub_assemblies")
      .select("child_template_id")
      .eq("parent_template_id", tid);
    for (const row of (data || []) as { child_template_id: string }[]) {
      if (!allTemplateIds.has(row.child_template_id)) queue.push(row.child_template_id);
    }
  }
  const templateIdArr = Array.from(allTemplateIds);

  const [matsRes, partsRes, subLinksRes, tplRes, rmInvRes, ppInvRes, fabInvRes] = await Promise.all([
    supabase
      .from("product_template_materials")
      .select("product_template_id, feet_per_unit, raw_materials(id, current_cost_per_foot)")
      .in("product_template_id", templateIdArr),
    supabase
      .from("product_template_parts")
      .select("product_template_id, quantity_per_unit, purchased_parts(id, current_cost_each)")
      .in("product_template_id", templateIdArr),
    supabase
      .from("product_template_sub_assemblies")
      .select("parent_template_id, child_template_id, quantity_per_unit")
      .in("parent_template_id", templateIdArr),
    supabase
      .from("product_templates")
      .select("id, name, is_stockable")
      .in("id", templateIdArr),
    supabase.from("raw_material_inventory").select("raw_material_id, stick_length_feet, quantity_sticks, cost_per_foot, purchase_date, entry_type"),
    supabase.from("purchased_parts_inventory").select("purchased_part_id, quantity, cost_each, purchase_date, entry_type"),
    supabase.from("fabricated_inventory").select("product_template_id, quantity, cost_per_unit, source, created_at"),
  ]);

  type TplMatRow = { product_template_id: string; feet_per_unit: number; raw_materials: { id: string; current_cost_per_foot: number } | null };
  type TplPartRow = { product_template_id: string; quantity_per_unit: number; purchased_parts: { id: string; current_cost_each: number } | null };
  type TplSubRow = { parent_template_id: string; child_template_id: string; quantity_per_unit: number };
  type TplRow = { id: string; name: string; is_stockable: boolean | null };
  type RmInvRow = { raw_material_id: string; stick_length_feet: number; quantity_sticks: number; cost_per_foot: number; purchase_date: string; entry_type: string | null };
  type PpInvRow = { purchased_part_id: string; quantity: number; cost_each: number; purchase_date: string; entry_type: string | null };
  type FabInvRow = { product_template_id: string; quantity: number; cost_per_unit: number; source: string; created_at: string };

  const tplMaterials = (matsRes.data || []) as unknown as TplMatRow[];
  const tplParts = (partsRes.data || []) as unknown as TplPartRow[];
  const tplSubs = (subLinksRes.data || []) as unknown as TplSubRow[];
  const tpls = (tplRes.data || []) as unknown as TplRow[];
  const rmInv = (rmInvRes.data || []) as unknown as RmInvRow[];
  const ppInv = (ppInvRes.data || []) as unknown as PpInvRow[];
  const fabInv = (fabInvRes.data || []) as unknown as FabInvRow[];

  const templateNames = new Map<string, string>(tpls.map((t) => [t.id, t.name]));
  const stockableIds = new Set<string>(tpls.filter((t) => t.is_stockable).map((t) => t.id));

  // Cost-rule helpers — identical to getJobCostReport's.
  function rawCost(rawMaterialId: string, fallback: number): number {
    const rows = rmInv.filter((r) => r.raw_material_id === rawMaterialId);
    if (rows.length === 0) return fallback;
    const layers: CostLayer[] = rows
      .filter((r) => isPriceLayer(r.entry_type, Number(r.stick_length_feet) * Number(r.quantity_sticks), Number(r.cost_per_foot)))
      .map((r) => ({ date: r.purchase_date, qty: Number(r.stick_length_feet) * Number(r.quantity_sticks), cost: Number(r.cost_per_foot) }));
    const out = rows.reduce((s, r) => {
      const f = Number(r.stick_length_feet) * Number(r.quantity_sticks);
      return f < 0 ? s + -f : s;
    }, 0);
    return highestCostOnHand(layers, out, fallback);
  }
  function partCost(purchasedPartId: string, fallback: number): number {
    const rows = ppInv.filter((r) => r.purchased_part_id === purchasedPartId);
    if (rows.length === 0) return fallback;
    const layers: CostLayer[] = rows
      .filter((r) => isPriceLayer(r.entry_type, Number(r.quantity), Number(r.cost_each)))
      .map((r) => ({ date: r.purchase_date, qty: Number(r.quantity), cost: Number(r.cost_each) }));
    const out = rows.reduce((s, r) => {
      const q = Number(r.quantity);
      return q < 0 ? s + -q : s;
    }, 0);
    return highestCostOnHand(layers, out, fallback);
  }
  function fabCost(productTemplateId: string): number {
    const rows = fabInv.filter((r) => r.product_template_id === productTemplateId);
    const layers: CostLayer[] = rows
      .filter((r) => (r.source === "build" || r.source === "opening") && Number(r.quantity) > 0)
      .map((r) => ({ date: r.created_at, qty: Number(r.quantity), cost: Number(r.cost_per_unit) }));
    if (layers.length === 0) return 0;
    const out = rows.reduce((s, r) => {
      const q = Number(r.quantity);
      return q < 0 ? s + -q : s;
    }, 0);
    return highestCostOnHand(layers, out, 0);
  }

  // Estimated BOM cost for ONE unit of a template: expand its tree, stopping at a
  // stockable child (which is pulled finished from stock and valued at its fab cost).
  function bomCostPerUnit(rootTemplateId: string): number {
    const matFeet = new Map<string, number>();
    const partQty = new Map<string, number>();
    const fabQty = new Map<string, number>();
    function expand(templateId: string, multiplier: number) {
      for (const m of tplMaterials.filter((x) => x.product_template_id === templateId)) {
        if (!m.raw_materials) continue;
        matFeet.set(m.raw_materials.id, (matFeet.get(m.raw_materials.id) || 0) + Number(m.feet_per_unit) * multiplier);
      }
      for (const p of tplParts.filter((x) => x.product_template_id === templateId)) {
        if (!p.purchased_parts) continue;
        partQty.set(p.purchased_parts.id, (partQty.get(p.purchased_parts.id) || 0) + Number(p.quantity_per_unit) * multiplier);
      }
      for (const link of tplSubs.filter((s) => s.parent_template_id === templateId)) {
        const childQty = multiplier * Number(link.quantity_per_unit);
        if (stockableIds.has(link.child_template_id)) {
          fabQty.set(link.child_template_id, (fabQty.get(link.child_template_id) || 0) + childQty);
        } else {
          expand(link.child_template_id, childQty);
        }
      }
    }
    expand(rootTemplateId, 1);

    let cost = 0;
    for (const [rmId, feet] of matFeet.entries()) {
      const fallback = tplMaterials.find((x) => x.raw_materials?.id === rmId)?.raw_materials?.current_cost_per_foot || 0;
      cost += feet * rawCost(rmId, Number(fallback));
    }
    for (const [ppId, qty] of partQty.entries()) {
      const fallback = tplParts.find((x) => x.purchased_parts?.id === ppId)?.purchased_parts?.current_cost_each || 0;
      cost += qty * partCost(ppId, Number(fallback));
    }
    for (const [childId, qty] of fabQty.entries()) {
      cost += qty * fabCost(childId);
    }
    return cost;
  }

  // 3) Weight each output by estCostPerUnit * quantity, then split the actual cost.
  const report = await getJobCostReport(jobId);
  const total = report.totalActualCost;

  const enriched = outputs.map((o) => {
    const estCostPerUnit = bomCostPerUnit(o.templateId);
    return { ...o, estCostPerUnit, weight: estCostPerUnit * o.quantity };
  });
  const totalWeight = enriched.reduce((s, e) => s + e.weight, 0);
  const totalUnits = enriched.reduce((s, e) => s + e.quantity, 0);

  return enriched.map((e) => {
    let totalCost: number;
    if (totalWeight > 0) {
      totalCost = total * (e.weight / totalWeight);
    } else {
      totalCost = totalUnits > 0 ? total * (e.quantity / totalUnits) : 0;
    }
    const costPerUnit = e.quantity > 0 ? totalCost / e.quantity : 0;
    return {
      templateId: e.templateId,
      name: templateNames.get(e.templateId) || "Item",
      quantity: e.quantity,
      estCostPerUnit: e.estCostPerUnit,
      costPerUnit,
      totalCost,
    };
  });
}
