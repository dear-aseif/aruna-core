import { z } from "zod";
import type { TenantTx } from "@/server/dal";
/**
 * Demo purchasing loader (task 14.4). The seeded Retail tenant needs suppliers and open purchase
 * orders, otherwise the supplier follow-up flow ends at "no purchase order on record" and a goods
 * receipt has nothing to be recorded against. They come from a separate file in the application
 * folder (`purchasing.json`), like the initial stock.
 *
 * Like the other loaders it seeds only what is missing: identity is the supplier name and the PO
 * reference, an existing one is left untouched, and a SKU the tenant does not have is an error. POs
 * are loaded with status 'ordered' (placed, awaiting delivery) and nothing received. One audit entry
 * commits with any insert; a run that inserts nothing writes nothing.
 */
export const PURCHASING_LOADED_AUDIT_TYPE = "retail.purchasing_loaded";
export const purchasingFile = z.strictObject({
  _note: z.string().optional(),
  suppliers: z.array(z.strictObject({ name: z.string().trim().min(1), contact: z.string().trim().min(1).optional() })),
  purchaseOrders: z.array(
    z.strictObject({
      reference: z.string().trim().min(1),
      supplier: z.string().trim().min(1),
      lines: z.array(z.strictObject({ sku: z.string().trim().min(1), qtyOrdered: z.number().int().positive() })).min(1),
    }),
  ),
});
export type PurchasingFile = z.infer<typeof purchasingFile>;
export interface PurchasingLoadResult {
  suppliersInserted: number;
  purchaseOrdersInserted: number;
  purchaseOrdersExisting: number;
}
export class PurchasingFileError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PurchasingFileError";
  }
}
export function parsePurchasing(doc: unknown): PurchasingFile {
  const r = purchasingFile.safeParse(doc);
  if (!r.success) throw new PurchasingFileError(`purchasing file is invalid: ${r.error.issues.map((i) => i.path.join(".")).join(", ")}`);
  const names = new Set(r.data.suppliers.map((s) => s.name));
  for (const po of r.data.purchaseOrders) if (!names.has(po.supplier)) throw new PurchasingFileError(`purchase order ${po.reference} names a supplier that is not listed: ${po.supplier}`);
  return r.data;
}
export async function loadPurchasing(tx: TenantTx, file: PurchasingFile): Promise<PurchasingLoadResult> {
  await tx.query("select pg_advisory_xact_lock(hashtextextended('aruna.retail.purchasing.' || $1::text, 0))", [tx.tenantId]);
  const result: PurchasingLoadResult = { suppliersInserted: 0, purchaseOrdersInserted: 0, purchaseOrdersExisting: 0 };
  const supplierIds = new Map<string, string>();
  for (const s of file.suppliers) {
    const found = await tx.maybeOne<{ id: string }>("select id from suppliers where name = $1 order by created_at, id limit 1", [s.name]);
    if (found) supplierIds.set(s.name, found.id);
    else {
      supplierIds.set(s.name, (await tx.insert<{ id: string }>("suppliers", { name: s.name, contact: s.contact ?? null })).id);
      result.suppliersInserted++;
    }
  }
  const skus = [...new Set(file.purchaseOrders.flatMap((p) => p.lines.map((l) => l.sku)))];
  const variants = await tx.query<{ id: string; sku: string }>("select id, sku from variants where sku = any($1::text[])", [skus]);
  const variantBySku = new Map(variants.map((v) => [v.sku, v.id]));
  const missing = skus.filter((s) => !variantBySku.has(s));
  if (missing.length) throw new PurchasingFileError(`purchasing lists SKUs the tenant does not have: ${missing.join(", ")}`);
  const references: string[] = [];
  for (const po of file.purchaseOrders) {
    if (await tx.maybeOne("select id from purchase_orders where reference = $1", [po.reference])) {
      result.purchaseOrdersExisting++;
      continue;
    }
    const row = await tx.insert<{ id: string }>("purchase_orders", { supplier_id: supplierIds.get(po.supplier), reference: po.reference, status: "ordered" });
    for (const l of po.lines) await tx.insert("po_lines", { po_id: row.id, variant_id: variantBySku.get(l.sku), qty_ordered: l.qtyOrdered, qty_received: 0 });
    result.purchaseOrdersInserted++;
    references.push(po.reference);
  }
  if (result.suppliersInserted || result.purchaseOrdersInserted) {
    await tx.audit(PURCHASING_LOADED_AUDIT_TYPE, { suppliers_inserted: result.suppliersInserted, purchase_orders_inserted: result.purchaseOrdersInserted, references });
  }
  return result;
}
