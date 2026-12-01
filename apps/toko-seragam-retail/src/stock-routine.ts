import type { TenantTx } from "@/server/dal";
import { getActivePlaybook } from "@/server/playbook";
import { createTaskTx } from "@/server/tasks";
import type { RoutineStep } from "@/server/routines/registry";

/**
 * The Retail stock routine (task 12.3, requirement 8.2, Property 7). Every variant whose stock is
 * at or below the Playbook's low-stock threshold (`thresholds.lowStock`, read from the tenant's
 * active Playbook, never hard-coded) is flagged in a Stock Task: one task per variant, origin
 * `routine`, agent `stock`, created through the task pipeline (`createTaskTx`: Queued, audited
 * `task.created` in the same transaction). The follow-up flow (12.4) takes it from there.
 *
 * Idempotent: a variant that already has an open Stock Task (any status except done, rejected or
 * expired; a failed task can still be retried by the owner, so it counts as open) gets no second
 * one. Once that task is closed and the variant is still low on a later run, it is flagged again.
 * Runs on the caller's tenant transaction only, so RLS limits it to that tenant, and a tenant that
 * is not on the Retail pack is skipped without any write.
 */
export const STOCK_AGENT = "stock";
export const LOW_STOCK_TASK_KIND = "retail.low_stock";
export const LOW_STOCK_STEP_ID = "retail.low_stock";
export const LOW_STOCK_FLAGGED_AUDIT_TYPE = "retail.low_stock_flagged";

export interface LowStockFlag {
  variantId: string;
  sku: string;
  quantity: number;
  /** The task that flags this variant: the one just created, or the open one that already existed. */
  taskId: string;
  created: boolean;
}
export interface LowStockRun {
  /** False when the tenant is not on the Retail pack or its Playbook has no threshold: nothing was done. */
  applicable: boolean;
  threshold: number | null;
  flags: LowStockFlag[];
  created: number;
}

interface LowRow {
  id: string;
  sku: string;
  size_label: string;
  colour: string | null;
  stock_qty: number;
  product_name: string;
}

/** The core rule, given the threshold. Caller is inside a tenant transaction. */
export async function flagLowStockTx(tx: TenantTx, threshold: number): Promise<LowStockRun> {
  // One writer per tenant at a time, so two overlapping runs cannot both create a task for a variant.
  await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`retail.low_stock:${tx.tenantId}`]);
  const low = await tx.query<LowRow>(
    `select v.id, v.sku, v.size_label, v.colour, v.stock_qty, p.name as product_name
       from variants v join products p on p.id = v.product_id and p.tenant_id = v.tenant_id
      where v.stock_qty <= $1
      order by v.sku`,
    [threshold],
  );
  const open = await tx.query<{ id: string; variant_id: string }>(
    `select id, payload->>'variant_id' as variant_id from tasks
      where agent = $1 and origin = 'routine' and payload->>'kind' = $2
        and status not in ('done', 'rejected', 'expired')`,
    [STOCK_AGENT, LOW_STOCK_TASK_KIND],
  );
  const openByVariant = new Map(open.map((t) => [t.variant_id, t.id]));
  const flags: LowStockFlag[] = [];
  for (const v of low) {
    const existing = openByVariant.get(v.id);
    if (existing) {
      flags.push({ variantId: v.id, sku: v.sku, quantity: v.stock_qty, taskId: existing, created: false });
      continue;
    }
    const task = await createTaskTx(tx, {
      title: `Low stock: ${v.product_name} ${v.size_label} (${v.sku})`,
      origin: "routine",
      agent: STOCK_AGENT,
      payload: {
        kind: LOW_STOCK_TASK_KIND,
        variant_id: v.id,
        sku: v.sku,
        product_name: v.product_name,
        size: v.size_label,
        colour: v.colour,
        stock_qty: v.stock_qty,
        threshold,
      },
    });
    flags.push({ variantId: v.id, sku: v.sku, quantity: v.stock_qty, taskId: task.id, created: true });
  }
  const created = flags.filter((f) => f.created);
  if (created.length > 0) {
    await tx.audit(LOW_STOCK_FLAGGED_AUDIT_TYPE, {
      threshold,
      flagged: flags.length,
      created: created.length,
      skus: created.map((f) => f.sku),
    });
  }
  return { applicable: true, threshold, flags, created: created.length };
}

/**
 * Stale purchase orders (design amendment #21, founder decision D, 30 Nov 2026). Only a PO with status
 * 'ordered' (placed, awaiting delivery) can be stale: a draft is not yet placed, and received and closed
 * POs are never chased. An ordered PO is stale when
 * it is not fully received (summed po_lines.qty_received below summed qty_ordered; qty_received is
 * the accumulated goods-receipt deltas) and was created more than STALE_PO_DAYS days before the
 * run's business date (both as calendar dates in the tenant timezone). Each stale PO gets its own
 * Stock Task (agent stock, origin routine, kind `stale_po`) as a follow-up candidate. Dedupe mirrors
 * low stock: no second open task for the same PO, a failed task counts as open. Read-only on stock
 * and PO state.
 */
export const STALE_PO_DAYS = 7;
export const STALE_PO_TASK_KIND = "stale_po";
export const STALE_PO_FLAGGED_AUDIT_TYPE = "retail.stale_po_flagged";

export interface StalePoFlag {
  purchaseOrderId: string;
  reference: string;
  ageDays: number;
  taskId: string;
  created: boolean;
}
export interface StalePoRun {
  flags: StalePoFlag[];
  created: number;
}
export interface StalePoRow {
  id: string;
  reference: string;
  supplier_id: string;
  supplier_name: string;
  age_days: number;
}
interface StalePoLineRow {
  po_id: string;
  variant_id: string;
  sku: string;
  qty_ordered: number;
  qty_received: number;
}

/** The stale-PO rule as a read-only query (shared by the routine step and the briefing section). */
export async function queryStalePurchaseOrders(tx: TenantTx, businessDate: string, timezone: string): Promise<StalePoRow[]> {
  return tx.query<StalePoRow>(
    `select po.id, po.reference, po.supplier_id, s.name as supplier_name,
            ($1::date - (po.created_at at time zone $2)::date)::int as age_days
       from purchase_orders po
       join suppliers s on s.id = po.supplier_id and s.tenant_id = po.tenant_id
      where po.status = 'ordered'
        and ($1::date - (po.created_at at time zone $2)::date) > $3
        and (select coalesce(sum(l.qty_received), 0) < coalesce(sum(l.qty_ordered), 0) from po_lines l where l.po_id = po.id and l.tenant_id = po.tenant_id)
      order by po.created_at, po.reference`,
    [businessDate, timezone, STALE_PO_DAYS],
  );
}
export async function flagStalePurchaseOrdersTx(tx: TenantTx, businessDate: string, timezone: string): Promise<StalePoRun> {
  await tx.query("select pg_advisory_xact_lock(hashtext($1))", [`retail.stale_po:${tx.tenantId}`]);
  const stale = await queryStalePurchaseOrders(tx, businessDate, timezone);
  if (stale.length === 0) return { flags: [], created: 0 };
  const lines = await tx.query<StalePoLineRow>(
    `select l.po_id, l.variant_id, v.sku, l.qty_ordered, l.qty_received
       from po_lines l join variants v on v.id = l.variant_id and v.tenant_id = l.tenant_id
      where l.po_id = any($1::uuid[]) and l.qty_received < l.qty_ordered
      order by v.sku`,
    [stale.map((p) => p.id)],
  );
  const open = await tx.query<{ id: string; po_id: string }>(
    `select id, payload->>'purchase_order_id' as po_id from tasks
      where agent = $1 and origin = 'routine' and payload->>'kind' = $2
        and status not in ('done', 'rejected', 'expired')`,
    [STOCK_AGENT, STALE_PO_TASK_KIND],
  );
  const openByPo = new Map(open.map((t) => [t.po_id, t.id]));
  const flags: StalePoFlag[] = [];
  for (const po of stale) {
    const existing = openByPo.get(po.id);
    if (existing) {
      flags.push({ purchaseOrderId: po.id, reference: po.reference, ageDays: po.age_days, taskId: existing, created: false });
      continue;
    }
    const task = await createTaskTx(tx, {
      title: `Stale PO: ${po.reference} (${po.age_days} days)`,
      origin: "routine",
      agent: STOCK_AGENT,
      payload: {
        kind: STALE_PO_TASK_KIND,
        purchase_order_id: po.id,
        reference: po.reference,
        supplier_id: po.supplier_id,
        supplier_name: po.supplier_name,
        age_days: po.age_days,
        outstanding_lines: lines
          .filter((l) => l.po_id === po.id)
          .map((l) => ({
            variant_id: l.variant_id,
            sku: l.sku,
            ordered: l.qty_ordered,
            received: l.qty_received,
            outstanding: l.qty_ordered - l.qty_received,
          })),
      },
    });
    flags.push({ purchaseOrderId: po.id, reference: po.reference, ageDays: po.age_days, taskId: task.id, created: true });
  }
  const created = flags.filter((f) => f.created);
  if (created.length > 0) {
    await tx.audit(STALE_PO_FLAGGED_AUDIT_TYPE, {
      business_date: businessDate,
      stale: flags.length,
      created: created.length,
      references: created.map((f) => f.reference),
    });
  }
  return { flags, created: created.length };
}

/** Standalone entry: reads the threshold from the tenant's active Playbook; skips non-Retail tenants. */
export async function flagLowStock(tx: TenantTx): Promise<LowStockRun> {
  const pb = await getActivePlaybook(tx);
  const threshold = pb.thresholds.lowStock;
  if (pb.pack !== "retail" || typeof threshold !== "number") return { applicable: false, threshold: null, flags: [], created: 0 };
  return flagLowStockTx(tx, threshold);
}

/** The step the shared routine engine runs for Retail tenants (registered in the pack composition point). */
export const lowStockStep: RoutineStep = {
  id: LOW_STOCK_STEP_ID,
  pack: "retail",
  async run(tx, ctx) {
    const threshold = ctx.playbook.thresholds.lowStock;
    const lowStock = typeof threshold === "number" ? await flagLowStockTx(tx, threshold) : { applicable: false };
    const stalePurchaseOrders = await flagStalePurchaseOrdersTx(tx, ctx.scheduleDate, ctx.timezone);
    return { ...lowStock, stalePurchaseOrders };
  },
};
