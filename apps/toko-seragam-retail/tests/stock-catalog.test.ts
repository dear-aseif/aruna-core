import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInWithPassword } from "@/server/auth";
import { hashPassword } from "@/server/auth/password";
import { NotFoundError, withTenant, type Caller } from "@/server/dal";
import { closeAllPools, withTenantSession } from "@/server/db";
import { activatePlaybook } from "@/server/playbook";
import { seedTenant, type SeedResult, type SeedTenant } from "@/server/seed/loader";
import { findPackScreen, loadShell } from "@/server/workspace";
import { PRODUCT_EDITED_AUDIT_TYPE, VARIANT_EDITED_AUDIT_TYPE, InvalidCatalogInputError, SkuTakenError } from "../src/catalog-edit";
import { InventoryFileError, loadInitialStock, parseInventory } from "../src/inventory-loader";
import {
  NotRetailPackError,
  editProductForOwner,
  editVariantForOwner,
  loadCatalog,
  loadStock,
  setStockForOwner,
} from "../src/owner";
import { InvalidStockError, STOCK_CHANGED_AUDIT_TYPE } from "../src/stock-service";
import { trackTenant } from "../../../tests/support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 12.2: stock service, owner catalog and stock operations, and the initial inventory seed.
// Real database, application runtime role for owner operations, synthetic tenants only.
const run = randomBytes(4).toString("hex");
const PLAYBOOK_FILE = "apps/toko-seragam-retail/playbook.json";
const INVENTORY_FILE = "apps/toko-seragam-retail/inventory.json";
const playbook = () => JSON.parse(readFileSync(PLAYBOOK_FILE, "utf8"));
const inventory = () => parseInventory(JSON.parse(readFileSync(INVENTORY_FILE, "utf8")));
const THRESHOLD = playbook().thresholds.lowStock as number;
interface Shop {
  tenantId: string;
  token: string;
  userId: string;
  seed: SeedResult;
  reader: Caller;
}
async function seedShop(label: string): Promise<Shop> {
  const t: SeedTenant = {
    key: "toko-seragam",
    tenantId: randomUUID(),
    playbookFile: PLAYBOOK_FILE,
    inventoryFile: INVENTORY_FILE,
    ownerEmail: `stock-${label}-${run}@toko-seragam.example`,
    pack: "retail",
  };
  trackTenant(t.tenantId);
  const seed = await seedTenant(t);
  const s = (await signInWithPassword(t.ownerEmail, seed.credential!.password))!;
  return { tenantId: t.tenantId, token: s.sessionToken, userId: s.context.userId, seed, reader: { tenantId: t.tenantId, actor: "owner", actorId: s.context.userId } };
}
let R1: Shop;
let R2: Shop;
let services: { tenantId: string; token: string };
beforeAll(async () => {
  R1 = await seedShop("one");
  R2 = await seedShop("two");
  // A Services tenant (Denana Playbook), to prove the Retail screens refuse it.
  const tenantId = randomUUID();
  const email = `stock-svc-${run}@unit.example`;
  const password = `pw-${randomBytes(12).toString("base64url")}`;
  const system: Caller = { tenantId, actor: "system", actorId: `stock-system-${run}` };
  trackTenant(tenantId);
  await withTenantSession(tenantId, async (c) => void (await c.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [tenantId, `Stock svc ${run}`])), "service");
  await withTenant(system, async (tx) => tx.insert("profiles", { email, password_hash: await hashPassword(password), role: "owner" }), "service");
  expect((await activatePlaybook(system, JSON.parse(readFileSync("apps/denana-services/playbook.json", "utf8")))).ok).toBe(true);
  services = { tenantId, token: (await signInWithPassword(email, password))!.sessionToken };
}, 180_000);
afterAll(async () => {
  await closeAllPools();
});
const stockAudits = (s: Shop) =>
  withTenant(s.reader, (tx) =>
    tx.query<{ actor: string; actor_id: string; payload: { variant_id: string; sku: string; before: number; after: number; delta: number; source: string } }>(
      "select actor, actor_id, payload from audit_log where type = $1 order by id",
      [STOCK_CHANGED_AUDIT_TYPE],
    ),
  );
const quantities = async (s: Shop) => Object.fromEntries((await loadStock(s.token)).rows.map((r) => [r.sku, r.quantity]));
const idOf = async (s: Shop, sku: string) => (await loadStock(s.token)).rows.find((r) => r.sku === sku)!.variantId;
const auditCount = (s: Shop, type: string) => withTenant(s.reader, async (tx) => (await tx.query("select 1 from audit_log where type = $1", [type])).length);
describe("initial inventory seed", () => {
  it("covers exactly the Playbook SKUs and mixes counts above and below the threshold", () => {
    const skus = playbook().catalog.products.flatMap((p: { variants: { sku: string }[] }) => p.variants.map((v) => v.sku)).sort();
    const stock = inventory().stock;
    expect(Object.keys(stock).sort()).toEqual(skus);
    expect(skus).toHaveLength(15);
    const low = Object.values(stock).filter((q) => q <= THRESHOLD).length;
    expect(low).toBeGreaterThan(0);
    expect(low).toBeLessThan(15);
    expect(Object.values(stock)).toContain(THRESHOLD); // the boundary is exercised
    expect(Object.values(stock)).toContain(THRESHOLD + 1);
  });
  it("applies every count through the stock service: one audit entry per variant, before 0, system actor", async () => {
    expect(R1.seed.inventory).toEqual({ applied: 15, skipped: 0 });
    const stock = inventory().stock;
    expect(await quantities(R1)).toEqual(stock);
    const audits = await stockAudits(R1);
    expect(audits).toHaveLength(15);
    const rows = (await loadStock(R1.token)).rows;
    for (const r of rows) {
      const a = audits.filter((x) => x.payload.variant_id === r.variantId);
      expect(a).toHaveLength(1);
      expect(a[0].payload).toMatchObject({ sku: r.sku, before: 0, after: stock[r.sku], delta: stock[r.sku], source: "inventory_seed" });
      expect(a[0].actor).toBe("system");
    }
  });
  it("flags exactly the variants at or below the Playbook threshold", async () => {
    const m = await loadStock(R1.token);
    expect(m.lowStockThreshold).toBe(THRESHOLD);
    for (const r of m.rows) expect(r.low, r.sku).toBe(inventory().stock[r.sku] <= THRESHOLD);
    expect(m.lowCount).toBe(m.rows.filter((r) => r.low).length);
    expect(m.lowCount).toBeGreaterThan(0);
    expect(m.lowCount).toBeLessThan(m.rows.length);
  });
  it("a re-run applies nothing and keeps an owner edit", async () => {
    const id = await idOf(R2, "KSD-PTH-M");
    await setStockForOwner(R2.token, id, 77);
    const again = await seedTenant({ key: "toko-seragam", tenantId: R2.tenantId, playbookFile: PLAYBOOK_FILE, inventoryFile: INVENTORY_FILE, ownerEmail: `stock-two-${run}@toko-seragam.example`, pack: "retail" });
    expect(again.inventory).toEqual({ applied: 0, skipped: 15 });
    expect((await quantities(R2))["KSD-PTH-M"]).toBe(77);
    expect(await stockAudits(R2)).toHaveLength(16); // 15 seed entries + the owner edit
  });
  it("refuses an inventory file naming a SKU the tenant does not have", async () => {
    await expect(withTenant({ ...R1.reader, actor: "system" }, (tx) => loadInitialStock(tx, parseInventory({ stock: { "NOPE-1": 3 } })), "service")).rejects.toBeInstanceOf(InventoryFileError);
    expect(() => parseInventory({ stock: { X: -1 } })).toThrow(InventoryFileError);
  });
});
describe("owner stock edit", () => {
  it("changes exactly the intended variant and writes exactly one audit entry with before and after", async () => {
    const before = await quantities(R1);
    const auditsBefore = (await stockAudits(R1)).length;
    const id = await idOf(R1, "KSD-PTH-M");
    expect(before["KSD-PTH-M"]).toBe(8);
    const r = await setStockForOwner(R1.token, id, 4);
    expect(r.change).toMatchObject({ sku: "KSD-PTH-M", before: 8, after: 4, delta: -4, changed: true });
    expect(await quantities(R1)).toEqual({ ...before, "KSD-PTH-M": 4 });
    const audits = await stockAudits(R1);
    expect(audits).toHaveLength(auditsBefore + 1);
    const mine = audits.filter((a) => a.payload.source === "owner_edit");
    expect(mine).toHaveLength(1); // R1 has had no other owner edit yet
    const last = mine[0];
    expect(last.payload).toEqual({ variant_id: id, sku: "KSD-PTH-M", before: 8, after: 4, delta: -4, source: "owner_edit" });
    expect(last.actor).toBe("owner");
    expect(last.actor_id).toBe(R1.userId);
  });
  it("shows the low-stock flag at and below the threshold, not above it", async () => {
    const id = await idOf(R1, "CSMP-BRU-M");
    for (const [qty, low] of [[THRESHOLD + 1, false], [THRESHOLD, true], [0, true], [THRESHOLD + 20, false]] as const) {
      const { row } = await setStockForOwner(R1.token, id, qty);
      expect(row.low, `qty ${qty}`).toBe(low);
      expect((await loadStock(R1.token)).rows.find((r) => r.variantId === id)!.low).toBe(low);
    }
  });
  it("an edit to the same count writes nothing; an invalid count is refused and changes nothing", async () => {
    const id = await idOf(R1, "RSMA-ABU-XL");
    const n = (await stockAudits(R1)).length;
    const same = await setStockForOwner(R1.token, id, inventory().stock["RSMA-ABU-XL"]);
    expect(same.change.changed).toBe(false);
    for (const bad of [-1, 1.5, "3", null, 2_000_000]) await expect(setStockForOwner(R1.token, id, bad)).rejects.toBeInstanceOf(InvalidStockError);
    expect((await stockAudits(R1)).length).toBe(n);
    expect((await quantities(R1))["RSMA-ABU-XL"]).toBe(inventory().stock["RSMA-ABU-XL"]);
  });
  it("reads the threshold from the tenant's Playbook, never a constant", async () => {
    const doc = playbook();
    doc.thresholds.lowStock = 10;
    expect((await activatePlaybook({ tenantId: R2.tenantId, actor: "operator", actorId: `stock-op-${run}` }, doc)).ok).toBe(true);
    const m = await loadStock(R2.token);
    expect(m.lowStockThreshold).toBe(10);
    const q = await quantities(R2);
    for (const r of m.rows) expect(r.low, r.sku).toBe(q[r.sku] <= 10);
    expect(m.rows.find((r) => r.sku === "CSMP-BRU-L")).toMatchObject({ quantity: 6, low: true }); // low only under the raised threshold
  });
});
describe("owner catalog edit", () => {
  it("edits a variant's colour with one audit entry holding before and after", async () => {
    const id = (await loadCatalog(R1.token)).products[0].variants[0].id;
    const n = await auditCount(R1, VARIANT_EDITED_AUDIT_TYPE);
    const r = await editVariantForOwner(R1.token, id, { size: "S", colour: " Putih Gading ", sku: "KSD-PTH-S" });
    expect(r).toEqual({ changed: true, fields: { colour: { before: "Putih", after: "Putih Gading" } } });
    expect((await loadCatalog(R1.token)).products[0].variants[0]).toMatchObject({ id, colour: "Putih Gading", size: "S", sku: "KSD-PTH-S", price: 55000 });
    expect(await auditCount(R1, VARIANT_EDITED_AUDIT_TYPE)).toBe(n + 1);
    expect((await editVariantForOwner(R1.token, id, { size: "S", colour: "Putih Gading", sku: "KSD-PTH-S" })).changed).toBe(false);
    expect(await auditCount(R1, VARIANT_EDITED_AUDIT_TYPE)).toBe(n + 1);
  });
  it("renames a product with one audit entry; refuses a taken SKU and empty values", async () => {
    const cat = await loadCatalog(R1.token);
    const p = cat.products[1];
    const n = await auditCount(R1, PRODUCT_EDITED_AUDIT_TYPE);
    expect((await editProductForOwner(R1.token, p.id, { name: "Celana SD Merah Tua" })).fields.name).toEqual({ before: p.name, after: "Celana SD Merah Tua" });
    expect(await auditCount(R1, PRODUCT_EDITED_AUDIT_TYPE)).toBe(n + 1);
    const v = cat.products[0].variants[1];
    await expect(editVariantForOwner(R1.token, v.id, { size: v.size, colour: "Putih", sku: "KSD-PTH-S" })).rejects.toBeInstanceOf(SkuTakenError);
    await expect(editProductForOwner(R1.token, p.id, { name: "   " })).rejects.toBeInstanceOf(InvalidCatalogInputError);
    expect(await auditCount(R1, PRODUCT_EDITED_AUDIT_TYPE)).toBe(n + 1);
  });
});
describe("tenant isolation and pack separation", () => {
  it("refuses a cross-tenant read and edit of another tenant's catalog and stock", async () => {
    const foreignVariant = await idOf(R2, "CSD-MRH-S");
    const foreignProduct = (await loadCatalog(R2.token)).products[0].id;
    const r2Before = await quantities(R2);
    const r2Audits = (await stockAudits(R2)).length;
    // read: tenant one's models hold none of tenant two's rows
    const mine = new Set([...(await loadCatalog(R1.token)).products.flatMap((p) => [p.id, ...p.variants.map((v) => v.id)]), ...(await loadStock(R1.token)).rows.map((r) => r.variantId)]);
    expect(mine.has(foreignVariant)).toBe(false);
    expect(mine.has(foreignProduct)).toBe(false);
    // edit: refused as not found, nothing changes
    await expect(setStockForOwner(R1.token, foreignVariant, 99)).rejects.toBeInstanceOf(NotFoundError);
    await expect(editVariantForOwner(R1.token, foreignVariant, { size: "X", colour: "X", sku: "HACK" })).rejects.toBeInstanceOf(NotFoundError);
    await expect(editProductForOwner(R1.token, foreignProduct, { name: "Hacked" })).rejects.toBeInstanceOf(NotFoundError);
    expect(await quantities(R2)).toEqual(r2Before);
    expect((await stockAudits(R2)).length).toBe(r2Audits);
    expect((await loadCatalog(R2.token)).products.map((p) => p.name)).not.toContain("Hacked");
  });
  it("refuses the Retail operations for a Services tenant and offers it no Retail screens", async () => {
    await expect(loadCatalog(services.token)).rejects.toBeInstanceOf(NotRetailPackError);
    await expect(loadStock(services.token)).rejects.toBeInstanceOf(NotRetailPackError);
    await expect(setStockForOwner(services.token, await idOf(R1, "KSD-PTH-S"), 1)).rejects.toBeInstanceOf(NotRetailPackError);
    const svc = (await loadShell(services.token))!;
    expect(svc.nav.map((n) => n.href)).not.toContain("/p/stock");
    expect(findPackScreen(svc.pack, "stock")).toBeNull();
    const shop = (await loadShell(R1.token))!;
    expect(shop.nav.filter((n) => n.kind === "pack").map((n) => n.href)).toEqual(["/p/catalog", "/p/stock"]);
    expect(findPackScreen(shop.pack, "bookings")).toBeNull();
  });
});
describe("stock has one writer", () => {
  function sources(dir: string, out: string[] = []): string[] {
    for (const n of readdirSync(dir)) {
      const p = join(dir, n);
      if (statSync(p).isDirectory()) {
        if (n !== "tests" && n !== "node_modules") sources(p, out);
      } else if (/\.tsx?$/.test(p)) out.push(p);
    }
    return out;
  }
  it("no module other than the stock service writes variants.stock_qty", () => {
    const writes = /update\s+variants\s+set[^;`"]*stock_qty|updateById\(\s*"variants"[^)]*stock_qty|insert\s+into\s+variants\s*\([^)]*stock_qty/is;
    for (const f of [...sources("src"), ...sources("apps"), ...sources("scripts")]) {
      if (f.endsWith("stock-service.ts")) continue;
      expect(readFileSync(f, "utf8").match(writes)?.[0], f).toBeUndefined();
    }
  });
});
