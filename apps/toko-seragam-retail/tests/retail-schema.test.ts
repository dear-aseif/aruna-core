import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeAllPools, withTenantSession } from "@/server/db";
import { withTenant, type Caller } from "@/server/dal";
import { trackTenant } from "../../../tests/support/ledger";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}

// Task 12.1: the retail tables against a real database, under the runtime roles. Synthetic tenants only.
const run = randomBytes(4).toString("hex");
const mk = (): Caller => ({ tenantId: randomUUID(), actor: "owner", actorId: randomUUID() });
const A = mk();
const B = mk();

async function provision(c: Caller, name: string) {
  trackTenant(c.tenantId);
  await withTenantSession(
    c.tenantId,
    async (cl) => void (await cl.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [c.tenantId, `Retail ${name} ${run}`])),
    "service",
  );
}

const ids = {} as Record<"productA" | "variantA" | "supplierA" | "poA" | "lineA" | "supplierB", string>;

beforeAll(async () => {
  await provision(A, "A");
  await provision(B, "B");
  await withTenant(A, async (tx) => {
    ids.productA = (await tx.insert<{ id: string }>("products", { tenant_id: A.tenantId, name: "Kemeja (synthetic)", category: "shirt" })).id;
    ids.variantA = (await tx.insert<{ id: string }>("variants", { tenant_id: A.tenantId, product_id: ids.productA, size_label: "M", colour: "white", sku: `SKU-${run}`, stock_qty: 4 })).id;
    ids.supplierA = (await tx.insert<{ id: string }>("suppliers", { tenant_id: A.tenantId, name: "Supplier A (synthetic)" })).id;
    ids.poA = (await tx.insert<{ id: string }>("purchase_orders", { tenant_id: A.tenantId, supplier_id: ids.supplierA, reference: `PO-${run}` })).id;
    ids.lineA = (await tx.insert<{ id: string }>("po_lines", { tenant_id: A.tenantId, po_id: ids.poA, variant_id: ids.variantA, qty_ordered: 10 })).id;
  });
  await withTenant(B, async (tx) => {
    ids.supplierB = (await tx.insert<{ id: string }>("suppliers", { tenant_id: B.tenantId, name: "Supplier B (synthetic)" })).id;
  });
}, 60_000);
afterAll(async () => {
  await closeAllPools();
});

const rows = (c: Caller, table: string) => withTenant(c, (tx) => tx.query(`select * from ${table}`));

describe("retail tables", () => {
  it("store a colour on the variant and no price", async () => {
    const [v] = await rows(A, "variants");
    expect(v).toMatchObject({ size_label: "M", colour: "white", stock_qty: 4 });
    expect(Object.keys(v).some((k) => /price/i.test(k))).toBe(false);
  });

  it("are invisible to another tenant (RLS)", async () => {
    for (const t of ["products", "variants", "suppliers", "purchase_orders", "po_lines"]) {
      expect(await rows(B, t), t).toHaveLength(t === "suppliers" ? 1 : 0);
    }
  });

  it("refuse a cross-tenant reference at the database (composite foreign key)", async () => {
    await expect(
      withTenant(A, (tx) => tx.insert("purchase_orders", { tenant_id: A.tenantId, supplier_id: ids.supplierB, reference: `PO-X-${run}` })),
    ).rejects.toThrow(/foreign key|violates/i);
  });

  it("refuse a duplicate SKU within a tenant, and a negative stock count", async () => {
    await expect(
      withTenant(A, (tx) => tx.insert("variants", { tenant_id: A.tenantId, product_id: ids.productA, size_label: "L", sku: `SKU-${run}` })),
    ).rejects.toThrow(/duplicate|unique/i);
    await expect(withTenant(A, (tx) => tx.updateById("variants", ids.variantA, { stock_qty: -1 }))).rejects.toThrow(/check/i);
  });

  it("goods_receipts is immutable under the runtime role", async () => {
    const rcpt = await withTenant(A, (tx) =>
      tx.insert<{ id: string }>("goods_receipts", { tenant_id: A.tenantId, po_id: ids.poA, lines: JSON.stringify([{ po_line_id: ids.lineA, qty: 3 }]), created_by: "test-12-1" }),
    );
    await expect(withTenant(A, (tx) => tx.updateById("goods_receipts", rcpt.id, { created_by: "someone-else" }))).rejects.toThrow(/permission denied/i);
    await expect(withTenant(A, (tx) => tx.query("delete from goods_receipts where id = $1", [rcpt.id]))).rejects.toThrow(/permission denied/i);
    // an empty receipt is not a receipt
    await expect(
      withTenant(A, (tx) => tx.insert("goods_receipts", { tenant_id: A.tenantId, po_id: ids.poA, lines: "[]", created_by: "test-12-1" })),
    ).rejects.toThrow(/check/i);
  });
});
