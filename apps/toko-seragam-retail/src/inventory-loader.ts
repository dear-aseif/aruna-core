import { z } from "zod";
import type { TenantTx } from "@/server/dal";
import { MAX_STOCK_QTY, STOCK_CHANGED_AUDIT_TYPE, setStock } from "./stock-service";
/**
 * Initial stock loader (task 12.2, founder decision 30 Nov 2026). Initial stock comes from a separate
 * inventory file (`inventory.json` in the application folder), not the Playbook, and is applied through
 * the stock service so every count has its before/after audit entry.
 *
 * Like the catalog loader it seeds only what is missing (design amendment #22): a variant that already
 * has any stock audit entry (an earlier seed or an owner edit) is skipped, so a re-run never overwrites
 * owner-edited stock. A SKU in the file that the tenant does not have is an error, not a silent skip.
 */
export const inventoryFile = z.strictObject({
  _note: z.string().optional(),
  stock: z.record(z.string().min(1), z.number().int().min(0).max(MAX_STOCK_QTY)),
});
export type InventoryFile = z.infer<typeof inventoryFile>;
export interface InventoryLoadResult {
  applied: number;
  skipped: number;
}
export class InventoryFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InventoryFileError";
  }
}
export function parseInventory(doc: unknown): InventoryFile {
  const r = inventoryFile.safeParse(doc);
  if (!r.success) throw new InventoryFileError(`inventory file is invalid: ${r.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  return r.data;
}
export async function loadInitialStock(tx: TenantTx, inventory: InventoryFile): Promise<InventoryLoadResult> {
  // Serialize with other loaders of this tenant, so two concurrent runs cannot both apply.
  await tx.query("select pg_advisory_xact_lock(hashtextextended('aruna.retail.inventory.' || $1::text, 0))", [tx.tenantId]);
  const skus = Object.keys(inventory.stock);
  const variants = await tx.query<{ id: string; sku: string; seeded: boolean }>(
    `select v.id, v.sku,
            exists (select 1 from audit_log a where a.type = $2 and a.payload->>'variant_id' = v.id::text) as seeded
       from variants v where v.sku = any($1::text[])`,
    [skus, STOCK_CHANGED_AUDIT_TYPE],
  );
  const known = new Set(variants.map((v) => v.sku));
  const missing = skus.filter((s) => !known.has(s));
  if (missing.length) throw new InventoryFileError(`inventory lists SKUs the tenant does not have: ${missing.join(", ")}`);
  const result: InventoryLoadResult = { applied: 0, skipped: 0 };
  for (const v of variants.sort((a, b) => a.sku.localeCompare(b.sku))) {
    if (v.seeded) {
      result.skipped++;
      continue;
    }
    await setStock(tx, v.id, inventory.stock[v.sku], "inventory_seed");
    result.applied++;
  }
  return result;
}
