import { NotFoundError, type TenantTx } from "@/server/dal";
/**
 * The Retail stock service (task 12.2, design §2.8). The one writer of `variants.stock_qty`:
 * every stock change is applied here, with the before and after quantities, and one audit entry
 * in the same transaction (the caller's DAL transaction). Nothing else may write the column.
 */
export const STOCK_CHANGED_AUDIT_TYPE = "retail.stock_changed";
/** Where a stock change came from. Recorded in the audit entry. Later tasks add their own (for example goods receipt, 12.5). */
export type StockChangeSource = "owner_edit" | "inventory_seed" | "goods_receipt";
/** Upper bound for one variant's count: a sanity limit well inside the integer column. */
export const MAX_STOCK_QTY = 1_000_000;
export class InvalidStockError extends Error {
  constructor() {
    super(`stock must be a whole number from 0 to ${MAX_STOCK_QTY}`);
    this.name = "InvalidStockError";
  }
}
export interface StockChange {
  variantId: string;
  sku: string;
  before: number;
  after: number;
  delta: number;
  /** False when the requested count equalled the current one: nothing was written and no audit entry exists. */
  changed: boolean;
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
export function parseStockQty(v: unknown): number {
  if (typeof v !== "number" || !Number.isInteger(v) || v < 0 || v > MAX_STOCK_QTY) throw new InvalidStockError();
  return v;
}
/**
 * Set one variant's stock count. The variant row is locked while the before value is read, so the
 * recorded before/after pair is always consistent with what was replaced. A variant that is not
 * visible to the caller's tenant is NotFoundError (row-level security hides other tenants' rows).
 */
export async function setStock(
  tx: TenantTx,
  variantId: string,
  quantity: unknown,
  source: StockChangeSource,
  extra: Record<string, unknown> = {},
): Promise<StockChange> {
  const after = parseStockQty(quantity);
  if (typeof variantId !== "string" || !UUID.test(variantId)) throw new NotFoundError("variants");
  const row = await tx.maybeOne<{ sku: string; stock_qty: number }>("select sku, stock_qty from variants where id = $1 for update", [variantId]);
  if (!row) throw new NotFoundError("variants");
  const before = row.stock_qty;
  if (before === after) return { variantId, sku: row.sku, before, after, delta: 0, changed: false };
  await tx.updateById("variants", variantId, { stock_qty: after, updated_at: new Date() });
  await tx.audit(STOCK_CHANGED_AUDIT_TYPE, { variant_id: variantId, sku: row.sku, before, after, delta: after - before, source, ...extra });
  return { variantId, sku: row.sku, before, after, delta: after - before, changed: true };
}
/**
 * Raise one variant's stock by exactly `delta` (a positive whole number), through the same audited
 * write path as `setStock`. The variant row is locked before the current count is read, so two
 * concurrent receipts for one variant each apply exactly once. `extra` is merged into the audit entry
 * (for example the goods receipt id).
 */
export async function addStock(tx: TenantTx, variantId: string, delta: number, source: StockChangeSource, extra: Record<string, unknown> = {}): Promise<StockChange> {
  if (!Number.isInteger(delta) || delta <= 0) throw new InvalidStockError();
  if (typeof variantId !== "string" || !UUID.test(variantId)) throw new NotFoundError("variants");
  const row = await tx.maybeOne<{ stock_qty: number }>("select stock_qty from variants where id = $1 for update", [variantId]);
  if (!row) throw new NotFoundError("variants");
  return setStock(tx, variantId, row.stock_qty + delta, source, extra);
}

/** One variant's current stock, with the product facts needed to name it. */
export interface StockFact {
  variantId: string;
  sku: string;
  productName: string;
  size: string;
  colour: string | null;
  quantity: number;
}
/**
 * The read path for stock facts (task 16.4, design amendment #9, R4). Every variant of the caller's
 * tenant (row-level security scopes the query), ordered by product name, then SKU. Read only: it takes
 * no lock and writes nothing. Question answers read stock only through this function.
 */
export async function readStockFacts(tx: TenantTx): Promise<StockFact[]> {
  const rows = await tx.query<{ id: string; sku: string; size_label: string; colour: string | null; stock_qty: number; product_name: string }>(
    `select v.id, v.sku, v.size_label, v.colour, v.stock_qty, p.name as product_name
       from variants v join products p on p.id = v.product_id and p.tenant_id = v.tenant_id
      order by p.name, v.sku`,
  );
  return rows.map((r) => ({ variantId: r.id, sku: r.sku, productName: r.product_name, size: r.size_label, colour: r.colour, quantity: r.stock_qty }));
}
