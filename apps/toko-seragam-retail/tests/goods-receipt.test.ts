import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInWithPassword } from "@/server/auth";
import { CrossTenantReferenceError, withTenant, type Caller, type TenantTx } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { seedTenant } from "@/server/seed/loader";
import {
  GOODS_RECEIPT_ANOMALY_AUDIT_TYPE,
  GOODS_RECEIPT_AUDIT_TYPE,
  InvalidReceiptError,
  ReceiptConflictError,
  ReceiptPoNotOrderedError,
} from "../src/goods-receipt";
import { recordGoodsReceiptForOwner } from "../src/owner";
import { STOCK_CHANGED_AUDIT_TYPE } from "../src/stock-service";
import { trackTenant } from "../../../tests/support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 12.5: goods receipt. Real database, application runtime role for the owner operation, synthetic tenants.
const run = randomBytes(4).toString("hex");
interface Shop {
  tenantId: string;
  token: string;
  system: Caller;
}
async function seedShop(label: string): Promise<Shop> {
  const tenantId = randomUUID();
  trackTenant(tenantId);
  const ownerEmail = `receipt-${label}-${run}@toko-seragam.example`;
  const seed = await seedTenant({
    key: "toko-seragam",
    tenantId,
    playbookFile: "apps/toko-seragam-retail/playbook.json",
    inventoryFile: "apps/toko-seragam-retail/inventory.json",
    ownerEmail,
    pack: "retail",
  });
  const s = (await signInWithPassword(ownerEmail, seed.credential!.password))!;
  return { tenantId, token: s.sessionToken, system: { tenantId, actor: "system", actorId: `receipt-test-${run}` } };
}
let A: Shop;
let B: Shop;
const inTenant = <T>(s: Shop, work: (tx: TenantTx) => Promise<T>) => withTenant(s.system, work, "service");
beforeAll(async () => {
  A = await seedShop("a");
  B = await seedShop("b");
}, 120_000);
afterAll(async () => {
  await closeAllPools();
});

let n = 0;
/** A PO with one line per [sku, ordered] pair. */
async function makePo(s: Shop, lines: [string, number][], status = "ordered") {
  return inTenant(s, async (tx) => {
    n += 1;
    const supplier = await tx.insert<{ id: string }>("suppliers", { name: `Pemasok ${run}-${n}` });
    const po = await tx.insert<{ id: string }>("purchase_orders", { supplier_id: supplier.id, reference: `PO-R-${run}-${n}`, status });
    const out: { lineId: string; variantId: string; sku: string }[] = [];
    for (const [sku, ordered] of lines) {
      const v = (await tx.query<{ id: string }>("select id from variants where sku = $1", [sku]))[0];
      const l = await tx.insert<{ id: string }>("po_lines", { po_id: po.id, variant_id: v.id, qty_ordered: ordered });
      out.push({ lineId: l.id, variantId: v.id, sku });
    }
    return { poId: po.id, lines: out };
  });
}
const stockOf = (s: Shop, variantId: string) => inTenant(s, async (tx) => (await tx.getById<{ stock_qty: number }>("variants", variantId)).stock_qty);
const lineReceived = (s: Shop, lineId: string) => inTenant(s, async (tx) => (await tx.getById<{ qty_received: number }>("po_lines", lineId)).qty_received);
const poStatus = (s: Shop, poId: string) => inTenant(s, async (tx) => (await tx.getById<{ status: string }>("purchase_orders", poId)).status);
const count = (s: Shop, sql: string, params: unknown[] = []) => inTenant(s, async (tx) => (await tx.query(sql, params)).length);
const auditCount = (s: Shop, type: string) => count(s, "select 1 from audit_log where type = $1", [type]);
const receiptCount = (s: Shop, poId: string) => count(s, "select 1 from goods_receipts where po_id = $1", [poId]);
const receive = (s: Shop, poId: string, lines: { po_line_id: string; qty: number }[], receiptId = randomUUID()) =>
  recordGoodsReceiptForOwner(s.token, { receiptId, poId, lines });

describe("delta arithmetic", () => {
  it("a receipt of delta N raises variant stock by exactly N and the PO line by exactly N", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 10]]);
    const l = po.lines[0];
    const before = await stockOf(A, l.variantId);
    const r = await receive(A, po.poId, [{ po_line_id: l.lineId, qty: 4 }]);
    expect(await stockOf(A, l.variantId)).toBe(before + 4);
    expect(await lineReceived(A, l.lineId)).toBe(4);
    expect(r).toMatchObject({ replayed: false, anomaly: false, poStatus: "ordered" });
    expect(r.lines[0]).toMatchObject({ qty: 4, qtyOrdered: 10, qtyReceived: 4, variance: -6, overReceived: false });
    // the stock audit entry records the exact delta and its source
    const audits = await inTenant(A, (tx) =>
      tx.query<{ payload: { variant_id: string; before: number; after: number; delta: number; source: string; receipt_id: string } }>(
        "select payload from audit_log where type = $1 and payload->>'receipt_id' = $2",
        [STOCK_CHANGED_AUDIT_TYPE, r.receiptId],
      ),
    );
    expect(audits).toHaveLength(1);
    expect(audits[0].payload).toMatchObject({ variant_id: l.variantId, before, after: before + 4, delta: 4, source: "goods_receipt" });
  });

  it("deltas accumulate across receipts; completing every line moves the PO to received, and a received PO takes no more", async () => {
    const po = await makePo(A, [
      ["KSD-PTH-M", 6],
      ["KSD-PTH-S", 3],
    ]);
    const [l1, l2] = po.lines;
    const s1 = await stockOf(A, l1.variantId);
    await receive(A, po.poId, [{ po_line_id: l1.lineId, qty: 2 }]);
    await receive(A, po.poId, [
      { po_line_id: l1.lineId, qty: 4 },
      { po_line_id: l2.lineId, qty: 1 },
    ]);
    expect(await lineReceived(A, l1.lineId)).toBe(6);
    expect(await stockOf(A, l1.variantId)).toBe(s1 + 6);
    expect(await poStatus(A, po.poId)).toBe("ordered"); // l2 still short
    const last = await receive(A, po.poId, [{ po_line_id: l2.lineId, qty: 2 }]);
    expect(last).toMatchObject({ poStatus: "received", anomaly: false });
    expect(await poStatus(A, po.poId)).toBe("received");
    await expect(receive(A, po.poId, [{ po_line_id: l2.lineId, qty: 1 }])).rejects.toBeInstanceOf(ReceiptPoNotOrderedError);
    expect(await lineReceived(A, l2.lineId)).toBe(3);
  });
});

describe("idempotency", () => {
  it("the same receipt submitted twice changes stock exactly once", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 10]]);
    const l = po.lines[0];
    const before = await stockOf(A, l.variantId);
    const id = randomUUID();
    const first = await receive(A, po.poId, [{ po_line_id: l.lineId, qty: 5 }], id);
    const second = await receive(A, po.poId, [{ po_line_id: l.lineId, qty: 5 }], id);
    expect(first.replayed).toBe(false);
    expect(second.replayed).toBe(true);
    expect(await stockOf(A, l.variantId)).toBe(before + 5);
    expect(await lineReceived(A, l.lineId)).toBe(5);
    expect(await receiptCount(A, po.poId)).toBe(1);
  });

  it("a replay after the PO became received is still answered from the record", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 2]]);
    const id = randomUUID();
    await receive(A, po.poId, [{ po_line_id: po.lines[0].lineId, qty: 2 }], id);
    expect(await poStatus(A, po.poId)).toBe("received");
    const again = await receive(A, po.poId, [{ po_line_id: po.lines[0].lineId, qty: 2 }], id);
    expect(again).toMatchObject({ replayed: true, poStatus: "received" });
  });

  it("the same id with different quantities is a conflict and writes nothing", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 10]]);
    const l = po.lines[0];
    const id = randomUUID();
    await receive(A, po.poId, [{ po_line_id: l.lineId, qty: 3 }], id);
    await expect(receive(A, po.poId, [{ po_line_id: l.lineId, qty: 4 }], id)).rejects.toBeInstanceOf(ReceiptConflictError);
    expect(await lineReceived(A, l.lineId)).toBe(3);
  });
});

describe("variance (R8.5)", () => {
  it("a partial receipt leaves the PO open with no anomaly", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 10]]);
    const anomalies = await auditCount(A, GOODS_RECEIPT_ANOMALY_AUDIT_TYPE);
    const r = await receive(A, po.poId, [{ po_line_id: po.lines[0].lineId, qty: 7 }]);
    expect(r).toMatchObject({ poStatus: "ordered", anomaly: false });
    expect(await poStatus(A, po.poId)).toBe("ordered");
    expect(await auditCount(A, GOODS_RECEIPT_ANOMALY_AUDIT_TYPE)).toBe(anomalies);
  });

  it("an over-receipt is recorded in full and flagged, never capped", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 10]]);
    const l = po.lines[0];
    const before = await stockOf(A, l.variantId);
    const flagged = await auditCount(A, GOODS_RECEIPT_ANOMALY_AUDIT_TYPE);
    const r = await receive(A, po.poId, [{ po_line_id: l.lineId, qty: 13 }]);
    expect(await stockOf(A, l.variantId)).toBe(before + 13);
    expect(await lineReceived(A, l.lineId)).toBe(13);
    expect(r).toMatchObject({ anomaly: true, poStatus: "received" });
    expect(r.lines[0]).toMatchObject({ variance: 3, overReceived: true });
    expect(await auditCount(A, GOODS_RECEIPT_ANOMALY_AUDIT_TYPE)).toBe(flagged + 1);
    const entry = await inTenant(A, (tx) => tx.query<{ payload: { over_received: { variance: number }[] } }>("select payload from audit_log where type = $1 and payload->>'receipt_id' = $2", [GOODS_RECEIPT_ANOMALY_AUDIT_TYPE, r.receiptId]));
    expect(entry[0].payload.over_received[0].variance).toBe(3);
  });
});

describe("refusals write nothing", () => {
  const snapshot = async (s: Shop, poId: string, variantId: string, lineId: string) => ({
    stock: await stockOf(s, variantId),
    received: await lineReceived(s, lineId),
    status: await poStatus(s, poId),
    receipts: await receiptCount(s, poId),
    audits: await auditCount(s, GOODS_RECEIPT_AUDIT_TYPE),
    stockAudits: await auditCount(s, STOCK_CHANGED_AUDIT_TYPE),
  });

  it("negative, zero, fractional and duplicate quantities are rejected", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 10]]);
    const l = po.lines[0];
    const before = await snapshot(A, po.poId, l.variantId, l.lineId);
    for (const qty of [-1, 0, 1.5, Number.NaN, "3" as unknown as number]) {
      await expect(receive(A, po.poId, [{ po_line_id: l.lineId, qty }])).rejects.toBeInstanceOf(InvalidReceiptError);
    }
    await expect(
      receive(A, po.poId, [
        { po_line_id: l.lineId, qty: 1 },
        { po_line_id: l.lineId, qty: 1 },
      ]),
    ).rejects.toBeInstanceOf(InvalidReceiptError);
    expect(await snapshot(A, po.poId, l.variantId, l.lineId)).toEqual(before);
  });

  it("a negative line in a mixed receipt rejects the whole receipt", async () => {
    const po = await makePo(A, [
      ["KSD-PTH-L", 10],
      ["KSD-PTH-M", 10],
    ]);
    const before = await snapshot(A, po.poId, po.lines[0].variantId, po.lines[0].lineId);
    await expect(
      receive(A, po.poId, [
        { po_line_id: po.lines[0].lineId, qty: 5 },
        { po_line_id: po.lines[1].lineId, qty: -2 },
      ]),
    ).rejects.toBeInstanceOf(InvalidReceiptError);
    expect(await snapshot(A, po.poId, po.lines[0].variantId, po.lines[0].lineId)).toEqual(before);
  });

  it.each(["draft", "closed", "received"])("a receipt against a %s PO is refused", async (status) => {
    const po = await makePo(A, [["KSD-PTH-L", 10]], status);
    const l = po.lines[0];
    const before = await snapshot(A, po.poId, l.variantId, l.lineId);
    await expect(receive(A, po.poId, [{ po_line_id: l.lineId, qty: 2 }])).rejects.toBeInstanceOf(ReceiptPoNotOrderedError);
    expect(await snapshot(A, po.poId, l.variantId, l.lineId)).toEqual(before);
  });

  it("a line of another purchase order of the same tenant is rejected", async () => {
    const po1 = await makePo(A, [["KSD-PTH-L", 10]]);
    const po2 = await makePo(A, [["KSD-PTH-L", 10]]);
    await expect(receive(A, po1.poId, [{ po_line_id: po2.lines[0].lineId, qty: 1 }])).rejects.toBeInstanceOf(InvalidReceiptError);
    expect(await lineReceived(A, po2.lines[0].lineId)).toBe(0);
  });

  it("a failure after the stock update rolls the whole receipt back (stock over the limit)", async () => {
    const po = await makePo(A, [["KSD-PTH-L", 10]]);
    const l = po.lines[0];
    const before = await snapshot(A, po.poId, l.variantId, l.lineId);
    await expect(receive(A, po.poId, [{ po_line_id: l.lineId, qty: 2_000_000 }])).rejects.toThrow();
    expect(await snapshot(A, po.poId, l.variantId, l.lineId)).toEqual(before);
  });
});

describe("tenant isolation", () => {
  it("a receipt naming another tenant's PO or line is refused, audited, and changes nothing", async () => {
    const theirs = await makePo(B, [["KSD-PTH-L", 10]]);
    const mine = await makePo(A, [["KSD-PTH-L", 10]]);
    const attempts = await auditCount(A, "security.cross_tenant_attempt");
    const before = await stockOf(B, theirs.lines[0].variantId);

    await expect(receive(A, theirs.poId, [{ po_line_id: theirs.lines[0].lineId, qty: 3 }])).rejects.toBeInstanceOf(CrossTenantReferenceError);
    // own PO, other tenant's line (and therefore variant)
    await expect(receive(A, mine.poId, [{ po_line_id: theirs.lines[0].lineId, qty: 3 }])).rejects.toBeInstanceOf(CrossTenantReferenceError);
    // a receipt id that already belongs to the other tenant
    const taken = randomUUID();
    await receive(B, theirs.poId, [{ po_line_id: theirs.lines[0].lineId, qty: 1 }], taken);
    await expect(receive(A, mine.poId, [{ po_line_id: mine.lines[0].lineId, qty: 3 }], taken)).rejects.toBeInstanceOf(CrossTenantReferenceError);

    expect(await auditCount(A, "security.cross_tenant_attempt")).toBe(attempts + 3);
    expect(await stockOf(B, theirs.lines[0].variantId)).toBe(before + 1); // only B's own receipt
    expect(await lineReceived(B, theirs.lines[0].lineId)).toBe(1);
    expect(await lineReceived(A, mine.lines[0].lineId)).toBe(0);
    expect(await receiptCount(A, mine.poId)).toBe(0);
  });
});
