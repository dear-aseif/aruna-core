import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { AuthenticationError, signInWithPassword } from "@/server/auth";
import { withTenant } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { SEED_TENANTS, seedTenant } from "@/server/seed/loader";
import { PurchasingFileError, parsePurchasing } from "../src/purchasing-loader";
import { describeRetailError, recordGoodsReceiptForOwner } from "../src/owner";
import { trackTenant } from "../../../tests/support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 14.4: the purchasing seed step (suppliers and 'ordered' purchase orders) and the owner goods-receipt entry point.
// Synthetic tenant with a random id; the shared seed tenants are never touched.
vi.setConfig({ testTimeout: 180_000 });
const run = randomBytes(4).toString("hex");
const base = SEED_TENANTS.find((t) => t.key === "toko-seragam")!;
afterAll(async () => {
  await closeAllPools();
});
const seed = (tenantId: string, ownerEmail: string) => seedTenant({ ...base, tenantId, ownerEmail, historyFile: undefined });
describe("purchasing seed step", () => {
  it("is part of the Toko Seragam seed, inserts suppliers, ordered POs and lines, and a second run inserts nothing", async () => {
    expect(base.purchasingFile).toBe("apps/toko-seragam-retail/purchasing.json");
    const tenantId = randomUUID();
    trackTenant(tenantId);
    const email = `purchasing-${run}@toko-seragam.example`;
    const first = await seed(tenantId, email);
    expect(first.purchasing).toEqual({ suppliersInserted: 2, purchaseOrdersInserted: 2, purchaseOrdersExisting: 0 });
    const second = await seed(tenantId, email);
    expect(second.purchasing).toEqual({ suppliersInserted: 0, purchaseOrdersInserted: 0, purchaseOrdersExisting: 2 });
    const system = { tenantId, actor: "system" as const, actorId: `purchasing-test-${run}` };
    const state = await withTenant(
      system,
      async (tx) => ({
        suppliers: (await tx.query("select 1 from suppliers")).length,
        pos: await tx.query<{ reference: string; status: string; received: number }>(
          "select po.reference, po.status, (select coalesce(sum(qty_received), 0)::int from po_lines l where l.po_id = po.id) as received from purchase_orders po order by po.reference",
        ),
        lines: (await tx.query("select 1 from po_lines l join variants v on v.id = l.variant_id")).length,
        audits: (await tx.query("select 1 from audit_log where type = 'retail.purchasing_loaded'")).length,
      }),
      "service",
    );
    expect(state.suppliers).toBe(2);
    expect(state.pos).toEqual([
      { reference: "PO-2026-001", status: "ordered", received: 0 },
      { reference: "PO-2026-002", status: "ordered", received: 0 },
    ]);
    expect(state.lines).toBe(3);
    expect(state.audits).toBe(1); // the second run wrote nothing
  });
  it("rejects a file naming an unlisted supplier or an unknown SKU", async () => {
    expect(() => parsePurchasing({ suppliers: [], purchaseOrders: [{ reference: "P", supplier: "X", lines: [{ sku: "A", qtyOrdered: 1 }] }] })).toThrow(PurchasingFileError);
    expect(() => parsePurchasing({ suppliers: [{ name: "X" }], purchaseOrders: [{ reference: "P", supplier: "X", lines: [{ sku: "A", qtyOrdered: 0 }] }] })).toThrow(PurchasingFileError);
  });
  it("the seeded purchase order takes an owner goods receipt, and the owner entry point refuses a missing session", async () => {
    const tenantId = randomUUID();
    trackTenant(tenantId);
    const email = `purchasing-receipt-${run}@toko-seragam.example`;
    const r = await seed(tenantId, email);
    const token = (await signInWithPassword(email, r.credential!.password))!.sessionToken;
    const system = { tenantId, actor: "system" as const, actorId: `purchasing-test-${run}` };
    const po = await withTenant(
      system,
      async (tx) => {
        const p = (await tx.query<{ id: string }>("select id from purchase_orders where reference = 'PO-2026-002'"))[0];
        const l = (await tx.query<{ id: string; variant_id: string }>("select id, variant_id from po_lines where po_id = $1", [p.id]))[0];
        return { poId: p.id, lineId: l.id, variantId: l.variant_id, stock: (await tx.getById<{ stock_qty: number }>("variants", l.variant_id)).stock_qty };
      },
      "service",
    );
    const out = await recordGoodsReceiptForOwner(token, { receiptId: randomUUID(), poId: po.poId, lines: [{ po_line_id: po.lineId, qty: 4 }] });
    expect(out).toBeTruthy();
    const after = await withTenant(system, async (tx) => (await tx.getById<{ stock_qty: number }>("variants", po.variantId)).stock_qty, "service");
    expect(after).toBe(po.stock + 4);
    const err = await recordGoodsReceiptForOwner(undefined, { receiptId: randomUUID(), poId: po.poId, lines: [] }).catch((e) => e);
    expect(err).toBeInstanceOf(AuthenticationError);
    expect(describeRetailError(err)).toEqual({ status: 401, code: "unauthenticated" });
    const unchanged = await withTenant(system, async (tx) => (await tx.getById<{ stock_qty: number }>("variants", po.variantId)).stock_qty, "service");
    expect(unchanged).toBe(after);
  });
});
