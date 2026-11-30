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
    if (typeof threshold !== "number") return { applicable: false };
    return flagLowStockTx(tx, threshold);
  },
};
