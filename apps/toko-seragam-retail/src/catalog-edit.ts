import { NotFoundError, type TenantTx } from "@/server/dal";
/**
 * Owner edits to catalog data (task 12.2): a product's name, and a variant's size, colour and SKU.
 * DAL-only, one audit entry per edit with the before and after values of the fields that changed,
 * in the same transaction. Stock is not edited here; it goes through the stock service. Prices live
 * in the Playbook and are not editable (there is no price column).
 */
export const PRODUCT_EDITED_AUDIT_TYPE = "retail.product_edited";
export const VARIANT_EDITED_AUDIT_TYPE = "retail.variant_edited";
export class InvalidCatalogInputError extends Error {
  constructor(readonly field: string) {
    super(`invalid catalog field: ${field}`);
    this.name = "InvalidCatalogInputError";
  }
}
export class SkuTakenError extends Error {
  constructor() {
    super("another variant of this tenant already uses that SKU");
    this.name = "SkuTakenError";
  }
}
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
function text(v: unknown, field: string, max: number): string {
  if (typeof v !== "string") throw new InvalidCatalogInputError(field);
  const s = v.trim();
  if (s.length === 0 || s.length > max) throw new InvalidCatalogInputError(field);
  return s;
}
function idOf(v: unknown, table: string): string {
  if (typeof v !== "string" || !UUID.test(v)) throw new NotFoundError(table);
  return v;
}
export interface EditResult {
  changed: boolean;
  /** Changed fields only, as before/after pairs. */
  fields: Record<string, { before: string | null; after: string }>;
}
export async function editProduct(tx: TenantTx, productId: unknown, input: { name?: unknown }): Promise<EditResult> {
  const id = idOf(productId, "products");
  const name = text(input.name, "name", 120);
  const row = await tx.maybeOne<{ name: string }>("select name from products where id = $1 for update", [id]);
  if (!row) throw new NotFoundError("products");
  if (row.name === name) return { changed: false, fields: {} };
  await tx.updateById("products", id, { name, updated_at: new Date() });
  const fields = { name: { before: row.name, after: name } };
  await tx.audit(PRODUCT_EDITED_AUDIT_TYPE, { product_id: id, fields });
  return { changed: true, fields };
}
export async function editVariant(tx: TenantTx, variantId: unknown, input: { size?: unknown; colour?: unknown; sku?: unknown }): Promise<EditResult> {
  const id = idOf(variantId, "variants");
  const next = { size_label: text(input.size, "size", 40), colour: text(input.colour, "colour", 40), sku: text(input.sku, "sku", 60) };
  const row = await tx.maybeOne<{ size_label: string; colour: string | null; sku: string }>(
    "select size_label, colour, sku from variants where id = $1 for update",
    [id],
  );
  if (!row) throw new NotFoundError("variants");
  const fields: EditResult["fields"] = {};
  for (const k of ["size_label", "colour", "sku"] as const) if (row[k] !== next[k]) fields[k] = { before: row[k], after: next[k] };
  if (Object.keys(fields).length === 0) return { changed: false, fields };
  if (fields.sku) {
    const taken = await tx.maybeOne("select 1 as x from variants where sku = $1 and id <> $2", [next.sku, id]);
    if (taken) throw new SkuTakenError();
  }
  await tx.updateById("variants", id, { size_label: next.size_label, colour: next.colour, sku: next.sku, updated_at: new Date() });
  await tx.audit(VARIANT_EDITED_AUDIT_TYPE, { variant_id: id, sku: next.sku, fields });
  return { changed: true, fields };
}
