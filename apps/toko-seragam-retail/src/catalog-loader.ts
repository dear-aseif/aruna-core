import type { TenantTx } from "@/server/dal";
import type { RetailCatalog } from "./pack";

/**
 * Retail catalog loader (task 12.1, founder decision 30 Nov 2026; design §2.2 "activation seeds the
 * tenant's records", amendment #22). Loads the Playbook catalog into `products` and `variants`.
 *
 * Identity is (tenant, SKU): `variants` has unique (tenant_id, sku), and a variant whose SKU already
 * exists is left exactly as it is. A re-run therefore creates no duplicates and never overwrites an
 * owner-edited record (size, colour, stock), as amendment #22 requires: the Playbook seeds only what
 * is missing. A product is reused when one of its SKUs already exists (via that variant's product),
 * otherwise by name, and created only when neither exists.
 *
 * Stock is not written here: new variants start at the column default (0). Stock changes belong to
 * the stock service (task 12.2). Prices stay in the Playbook and are not stored.
 *
 * Runs on the caller's DAL transaction; when anything is inserted, one `retail.catalog_loaded` audit
 * entry commits with it. A run that inserts nothing writes nothing.
 */
export const CATALOG_LOADED_AUDIT_TYPE = "retail.catalog_loaded";

export interface CatalogLoadResult {
  productsInserted: number;
  variantsInserted: number;
  variantsExisting: number;
}

export async function loadRetailCatalog(tx: TenantTx, catalog: RetailCatalog): Promise<CatalogLoadResult> {
  // Serialize loaders for this tenant, so two concurrent runs cannot both create the same product.
  await tx.query("select pg_advisory_xact_lock(hashtextextended('aruna.retail.catalog.' || $1::text, 0))", [tx.tenantId]);
  const result: CatalogLoadResult = { productsInserted: 0, variantsInserted: 0, variantsExisting: 0 };
  const insertedSkus: string[] = [];
  for (const p of catalog.products) {
    const skus = p.variants.map((v) => v.sku);
    const known = await tx.query<{ sku: string; product_id: string }>(
      "select sku, product_id from variants where sku = any($1::text[]) order by created_at, id",
      [skus],
    );
    const existing = new Set(known.map((k) => k.sku));
    if (existing.size === skus.length) {
      result.variantsExisting += existing.size;
      continue;
    }
    let productId =
      known[0]?.product_id ??
      (await tx.maybeOne<{ id: string }>("select id from products where name = $1 order by created_at, id limit 1", [p.name]))?.id;
    if (!productId) {
      productId = (await tx.insert<{ id: string }>("products", { name: p.name })).id;
      result.productsInserted++;
    }
    for (const v of p.variants) {
      if (existing.has(v.sku)) {
        result.variantsExisting++;
        continue;
      }
      const row = await tx.maybeOne<{ id: string }>(
        `insert into variants (tenant_id, product_id, size_label, colour, sku) values ($1, $2, $3, $4, $5)
         on conflict (tenant_id, sku) do nothing returning id`,
        [tx.tenantId, productId, v.size, v.colour, v.sku],
      );
      if (row) {
        result.variantsInserted++;
        insertedSkus.push(v.sku);
      } else {
        result.variantsExisting++;
      }
    }
  }
  if (result.productsInserted || result.variantsInserted) {
    await tx.audit(CATALOG_LOADED_AUDIT_TYPE, {
      products_inserted: result.productsInserted,
      variants_inserted: result.variantsInserted,
      variants_existing: result.variantsExisting,
      skus: insertedSkus,
    });
  }
  return result;
}
