import { AuthenticationError, resolveSession } from "@/server/auth/service";
import { callerFromAuth, NotFoundError, withTenant, type TenantTx } from "@/server/dal";
import { getActivePlaybook } from "@/server/playbook";
import { describeBoardError } from "@/server/board/service";
import { ShellForbiddenError } from "@/server/workspace/shell";
import { editProduct, editVariant, InvalidCatalogInputError, SkuTakenError, type EditResult } from "./catalog-edit";
import { InvalidReceiptError, ReceiptConflictError, ReceiptPoNotOrderedError, recordGoodsReceipt, type ReceiptResult } from "./goods-receipt";
import { InvalidStockError, setStock, type StockChange } from "./stock-service";
/**
 * Owner operations of the Retail screens (task 12.2): the catalog and stock read models and the
 * edits. The tenant comes from the session, never from input. Owner sessions only, and only for a
 * tenant whose active pack is retail: a Services tenant is refused (NotRetailPackError, a 404).
 * The low-stock threshold is read from the tenant's active Playbook on every call, never hard-coded.
 */
export class NotRetailPackError extends Error {
  constructor() {
    super("the Retail screens are for tenants running the Retail pack");
    this.name = "NotRetailPackError";
  }
}
export interface CatalogVariant {
  id: string;
  sku: string;
  size: string;
  colour: string | null;
  /** Whole currency units from the Playbook catalog (the database stores no price); null when the Playbook has no entry for the SKU. */
  price: number | null;
}
export interface CatalogProduct {
  id: string;
  name: string;
  variants: CatalogVariant[];
}
export interface CatalogModel {
  products: CatalogProduct[];
}
export interface StockRow {
  variantId: string;
  sku: string;
  productName: string;
  size: string;
  colour: string | null;
  quantity: number;
  /** True when quantity is at or below the Playbook's low-stock threshold. */
  low: boolean;
}
export interface StockModel {
  /** The tenant's Playbook threshold (`thresholds.lowStock`). */
  lowStockThreshold: number;
  lowCount: number;
  rows: StockRow[];
}
async function retailTx<T>(token: unknown, work: (tx: TenantTx) => Promise<T>): Promise<T> {
  const auth = await resolveSession(token);
  if (!auth) throw new AuthenticationError();
  if (auth.role !== "owner") throw new ShellForbiddenError();
  return withTenant(callerFromAuth(auth), async (tx) => {
    if ((await getActivePlaybook(tx)).pack !== "retail") throw new NotRetailPackError();
    return work(tx);
  });
}
/** Playbook order and prices by SKU, so the lists follow the shop's own catalog order. */
function playbookIndex(catalog: unknown): Map<string, { order: number; price: number | null }> {
  const out = new Map<string, { order: number; price: number | null }>();
  const products = (catalog as { products?: unknown } | null)?.products;
  if (!Array.isArray(products)) return out;
  for (const p of products)
    for (const v of Array.isArray(p?.variants) ? p.variants : [])
      if (typeof v?.sku === "string") out.set(v.sku, { order: out.size, price: typeof v.price === "number" ? v.price : null });
  return out;
}
interface JoinedRow {
  variant_id: string;
  sku: string;
  size_label: string;
  colour: string | null;
  stock_qty: number;
  product_id: string;
  product_name: string;
}
async function joined(tx: TenantTx): Promise<{ rows: JoinedRow[]; index: ReturnType<typeof playbookIndex>; threshold: number }> {
  const pb = await getActivePlaybook(tx);
  const index = playbookIndex(pb.catalog);
  const rows = await tx.query<JoinedRow>(
    `select v.id as variant_id, v.sku, v.size_label, v.colour, v.stock_qty, p.id as product_id, p.name as product_name
       from variants v join products p on p.id = v.product_id and p.tenant_id = v.tenant_id`,
  );
  const rank = (sku: string) => index.get(sku)?.order ?? Number.MAX_SAFE_INTEGER;
  rows.sort((a, b) => rank(a.sku) - rank(b.sku) || a.sku.localeCompare(b.sku));
  const threshold = pb.thresholds.lowStock;
  if (typeof threshold !== "number") throw new NotRetailPackError();
  return { rows, index, threshold };
}
export function loadCatalogTx(tx: TenantTx): Promise<CatalogModel> {
  return joined(tx).then(({ rows, index }) => {
    const products = new Map<string, CatalogProduct>();
    for (const r of rows) {
      const p = products.get(r.product_id) ?? { id: r.product_id, name: r.product_name, variants: [] };
      p.variants.push({ id: r.variant_id, sku: r.sku, size: r.size_label, colour: r.colour, price: index.get(r.sku)?.price ?? null });
      products.set(r.product_id, p);
    }
    return { products: [...products.values()] };
  });
}
export function loadStockTx(tx: TenantTx): Promise<StockModel> {
  return joined(tx).then(({ rows, threshold }) => {
    const out: StockRow[] = rows.map((r) => ({
      variantId: r.variant_id,
      sku: r.sku,
      productName: r.product_name,
      size: r.size_label,
      colour: r.colour,
      quantity: r.stock_qty,
      low: r.stock_qty <= threshold,
    }));
    return { lowStockThreshold: threshold, lowCount: out.filter((r) => r.low).length, rows: out };
  });
}
export const loadCatalog = (token: unknown): Promise<CatalogModel> => retailTx(token, loadCatalogTx);
export const loadStock = (token: unknown): Promise<StockModel> => retailTx(token, loadStockTx);
/** Owner stock edit: sets the count for one variant through the stock service. Returns the change and the row as it now stands. */
export async function setStockForOwner(token: unknown, variantId: unknown, quantity: unknown): Promise<{ change: StockChange; row: StockRow }> {
  return retailTx(token, async (tx) => {
    const change = await setStock(tx, variantId as string, quantity, "owner_edit");
    const row = (await loadStockTx(tx)).rows.find((r) => r.variantId === change.variantId);
    if (!row) throw new NotFoundError("variants");
    return { change, row };
  });
}
export const editProductForOwner = (token: unknown, productId: unknown, input: { name?: unknown }): Promise<EditResult> =>
  retailTx(token, (tx) => editProduct(tx, productId, input));
export const editVariantForOwner = (token: unknown, variantId: unknown, input: { size?: unknown; colour?: unknown; sku?: unknown }): Promise<EditResult> =>
  retailTx(token, (tx) => editVariant(tx, variantId, input));
/** Owner goods receipt (task 12.5): one DAL transaction; the tenant comes from the session. See goods-receipt.ts. */
export const recordGoodsReceiptForOwner = (token: unknown, input: unknown): Promise<ReceiptResult> => retailTx(token, (tx) => recordGoodsReceipt(tx, input));

/** HTTP mapping for the Retail routes. Null = not a known error; the caller rethrows. */
export function describeRetailError(e: unknown): { status: number; code: string } | null {
  if (e instanceof NotRetailPackError) return { status: 404, code: "not_found" };
  if (e instanceof InvalidStockError || e instanceof InvalidCatalogInputError) return { status: 400, code: "invalid_input" };
  if (e instanceof InvalidReceiptError) return { status: 400, code: "invalid_input" };
  if (e instanceof ReceiptPoNotOrderedError || e instanceof ReceiptConflictError) return { status: 409, code: "conflict" };
  if (e instanceof SkuTakenError) return { status: 409, code: "sku_taken" };
  return describeBoardError(e);
}
