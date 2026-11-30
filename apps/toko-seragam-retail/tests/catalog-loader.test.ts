import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeAllPools, withTenantSession } from "@/server/db";
import { withTenant, type Caller } from "@/server/dal";
import { activatePlaybook } from "@/server/playbook";
import { seedTenant, type SeedTenant } from "@/server/seed/loader";
import { CATALOG_LOADED_AUDIT_TYPE, loadRetailCatalog } from "../src/catalog-loader";
import type { RetailCatalog } from "../src/pack";
import { trackTenant } from "../../../tests/support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 12.1 (founder decision 30 Nov 2026): the Playbook catalog loads into products/variants,
// idempotently, by (tenant, SKU). Synthetic tenants only, real database, runtime service role.
const run = randomBytes(4).toString("hex");
const FILE = "apps/toko-seragam-retail/playbook.json";
const playbook = () => JSON.parse(readFileSync(FILE, "utf8"));
const fileCatalog = (): RetailCatalog => playbook().catalog;
const fileSkus = () => fileCatalog().products.flatMap((p) => p.variants.map((v) => v.sku)).sort();
const mk = (): Caller => ({ tenantId: randomUUID(), actor: "system", actorId: `catalog-test-${run}` });
const A = mk();
const B = mk();

async function provision(c: Caller, name: string) {
  trackTenant(c.tenantId);
  await withTenantSession(
    c.tenantId,
    async (cl) => void (await cl.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [c.tenantId, `Catalog ${name} ${run}`])),
    "service",
  );
  const doc = playbook();
  doc.business.name = `Catalog ${name} ${run} (synthetic)`;
  expect((await activatePlaybook({ ...c, actor: "operator" }, doc)).ok).toBe(true);
}
const load = (c: Caller, catalog = fileCatalog()) => withTenant(c, (tx) => loadRetailCatalog(tx, catalog), "service");
const variants = (c: Caller) =>
  withTenant(c, (tx) =>
    tx.query<{ sku: string; size_label: string; colour: string; stock_qty: number; product: string }>(
      "select v.sku, v.size_label, v.colour, v.stock_qty, p.name as product from variants v join products p on p.id = v.product_id order by v.sku",
    ),
  );
const count = async (c: Caller, table: string) => (await withTenant(c, (tx) => tx.query(`select 1 from ${table}`))).length;
const loadAudits = (c: Caller) => withTenant(c, (tx) => tx.query<{ payload: Record<string, unknown> }>("select payload from audit_log where type = $1", [CATALOG_LOADED_AUDIT_TYPE]));

beforeAll(async () => {
  await provision(A, "A");
  await provision(B, "B");
}, 60_000);
afterAll(async () => {
  await closeAllPools();
});

describe("Retail catalog loader", () => {
  it("loads every Playbook variant with its size and colour, one product per Playbook product", async () => {
    const r = await load(A);
    const cat = fileCatalog();
    expect(r).toEqual({ productsInserted: cat.products.length, variantsInserted: fileSkus().length, variantsExisting: 0 });
    const rows = await variants(A);
    expect(rows.map((v) => v.sku)).toEqual(fileSkus());
    for (const p of cat.products)
      for (const v of p.variants) expect(rows.find((x) => x.sku === v.sku)).toEqual({ sku: v.sku, size_label: v.size, colour: v.colour, stock_qty: 0, product: p.name });
    expect(await count(A, "products")).toBe(cat.products.length);
    const audits = await loadAudits(A);
    expect(audits).toHaveLength(1);
    expect(audits[0].payload).toMatchObject({ products_inserted: cat.products.length, variants_inserted: fileSkus().length });
  });

  it("a re-run creates no duplicates, writes no audit entry, and keeps owner edits", async () => {
    await withTenant(A, (tx) => tx.query("update variants set stock_qty = 9, colour = 'Putih Gading' where sku = $1", ["KSD-PTH-S"]));
    expect(await load(A)).toEqual({ productsInserted: 0, variantsInserted: 0, variantsExisting: fileSkus().length });
    expect(await count(A, "variants")).toBe(fileSkus().length);
    expect(await count(A, "products")).toBe(fileCatalog().products.length);
    expect((await variants(A)).find((v) => v.sku === "KSD-PTH-S")).toMatchObject({ stock_qty: 9, colour: "Putih Gading" });
    expect(await loadAudits(A)).toHaveLength(1);
  });

  it("a new variant in the Playbook joins its existing product; nothing else changes", async () => {
    const cat = fileCatalog();
    cat.products[0].variants.push({ sku: `KSD-PTH-XL-${run}`, size: "XL", colour: "Putih", price: 64000 });
    expect(await load(A, cat)).toEqual({ productsInserted: 0, variantsInserted: 1, variantsExisting: fileSkus().length });
    expect(await count(A, "products")).toBe(cat.products.length);
    expect((await variants(A)).find((v) => v.sku === `KSD-PTH-XL-${run}`)).toMatchObject({ product: cat.products[0].name, colour: "Putih" });
  });

  it("the same SKUs in another tenant are that tenant's own rows", async () => {
    expect((await load(B)).variantsInserted).toBe(fileSkus().length);
    expect((await variants(B)).map((v) => v.sku)).toEqual(fileSkus());
    expect(await count(A, "variants")).toBe(fileSkus().length + 1);
  });
});

describe("seed loader wiring", () => {
  it("seeding a Retail tenant loads its catalog once; seeding again inserts nothing", async () => {
    const t: SeedTenant = {
      key: "toko-seragam",
      tenantId: randomUUID(),
      playbookFile: FILE,
      ownerEmail: `catalog-seed-${run}@toko-seragam.example`,
      pack: "retail",
    };
    trackTenant(t.tenantId);
    const first = await seedTenant(t);
    expect(first.catalog).toEqual({ productsInserted: fileCatalog().products.length, variantsInserted: fileSkus().length, variantsExisting: 0 });
    const again = await seedTenant(t);
    expect(again.catalog).toEqual({ productsInserted: 0, variantsInserted: 0, variantsExisting: fileSkus().length });
    const c: Caller = { tenantId: t.tenantId, actor: "system", actorId: "catalog-test" };
    expect((await variants(c)).map((v) => v.sku)).toEqual(fileSkus());
  }, 60_000);
});
