import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { withTenant, type Caller, type TenantTx } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { ROUTINE_ACTOR_ID } from "@/server/routines";
import { transitionTask } from "@/server/tasks";
import { seedTenant } from "@/server/seed/loader";
import { STALE_PO_TASK_KIND, STOCK_AGENT, flagStalePurchaseOrdersTx } from "../src/stock-routine";
import { trackTenant } from "../../../tests/support/ledger";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 12.3, stale purchase orders (design amendment #21, founder decision D). Real database,
// synthetic tenants only. Business date 2031-10-20 in Asia/Makassar (UTC+8).
const run = randomBytes(4).toString("hex");
const TZ = "Asia/Makassar";
const TODAY = "2031-10-20";
const daysAgo = (n: number) => `2031-10-${String(20 - n).padStart(2, "0")}T04:00:00Z`;
const routine = (tenantId: string): Caller => ({ tenantId, actor: "system", actorId: ROUTINE_ACTOR_ID });
const R1 = randomUUID();
const R2 = randomUUID();
const inTenant = <T>(tenantId: string, work: (tx: TenantTx) => Promise<T>) => withTenant(routine(tenantId), work, "service");

async function seedShop(tenantId: string, label: string) {
  trackTenant(tenantId);
  await seedTenant({
    key: "toko-seragam",
    tenantId,
    playbookFile: "apps/toko-seragam-retail/playbook.json",
    inventoryFile: "apps/toko-seragam-retail/inventory.json",
    ownerEmail: `stale-${label}-${run}@toko-seragam.example`,
    pack: "retail",
  });
}

/** One PO with lines `[sku, ordered, received]`, created `age` days before the business date. */
async function makePo(tenantId: string, reference: string, age: number, lines: [string, number, number][], status = "ordered") {
  return inTenant(tenantId, async (tx) => {
    const supplier = (await tx.query<{ id: string }>("select id from suppliers where name = 'Supplier Synthetic'"))[0]
      ?? (await tx.insert<{ id: string }>("suppliers", { tenant_id: tenantId, name: "Supplier Synthetic" }));
    const po = await tx.insert<{ id: string }>("purchase_orders", {
      tenant_id: tenantId, supplier_id: supplier.id, reference, status, created_at: daysAgo(age),
    });
    for (const [sku, ordered, received] of lines) {
      const v = (await tx.query<{ id: string }>("select id from variants where sku = $1", [sku]))[0];
      await tx.insert("po_lines", { tenant_id: tenantId, po_id: po.id, variant_id: v.id, qty_ordered: ordered, qty_received: received });
    }
    return po.id;
  });
}
const stale = (tenantId: string) => inTenant(tenantId, (tx) => flagStalePurchaseOrdersTx(tx, TODAY, TZ));
const staleTasks = (tenantId: string) =>
  inTenant(tenantId, (tx) =>
    tx.query<{ id: string; status: string; origin: string; agent: string; payload: Record<string, unknown> }>(
      "select id, status, origin, agent, payload from tasks where payload->>'kind' = $1 order by payload->>'reference'",
      [STALE_PO_TASK_KIND],
    ),
  );

beforeAll(async () => {
  await seedShop(R1, "one");
  await seedShop(R2, "two");
}, 180_000);
afterAll(async () => {
  await closeAllPools();
});

describe("stale purchase orders", () => {
  it("surfaces a partially received PO created 8 days ago, with correct outstanding quantities", async () => {
    const poId = await makePo(R1, `PO-OLD-${run}`, 8, [["KSD-PTH-S", 10, 4], ["KSD-PTH-M", 6, 6], ["KSD-PTH-L", 5, 0]]);
    const r = await stale(R1);
    expect(r.created).toBe(1);
    const tasks = await staleTasks(R1);
    expect(tasks).toHaveLength(1);
    expect(tasks[0]).toMatchObject({ origin: "routine", agent: STOCK_AGENT, status: "queued" });
    expect(tasks[0].payload).toMatchObject({
      kind: "stale_po",
      purchase_order_id: poId,
      reference: `PO-OLD-${run}`,
      supplier_name: "Supplier Synthetic",
      age_days: 8,
    });
    const lines = tasks[0].payload.outstanding_lines as { sku: string; ordered: number; received: number; outstanding: number }[];
    expect(lines.map((l) => [l.sku, l.ordered, l.received, l.outstanding])).toEqual([
      ["KSD-PTH-L", 5, 0, 5],
      ["KSD-PTH-S", 10, 4, 6],
    ]);
    const audit = await inTenant(R1, (tx) => tx.query("select 1 from audit_log where type = 'task.created' and task_id = $1", [tasks[0].id]));
    expect(audit).toHaveLength(1);
  });

  it("does not surface a PO created 7 days ago or less, or an old fully received PO", async () => {
    await makePo(R1, `PO-7D-${run}`, 7, [["CSD-MRH-M", 3, 0]]);
    await makePo(R1, `PO-1D-${run}`, 1, [["CSD-MRH-M", 3, 0]]);
    await makePo(R1, `PO-DONE-${run}`, 30, [["CSD-MRH-M", 3, 3]]);
    const r = await stale(R1);
    expect(r.created).toBe(0);
    expect((await staleTasks(R1)).map((t) => t.payload.reference)).toEqual([`PO-OLD-${run}`]);
  });

  it("running twice creates no duplicate; a Failed task still counts as open", async () => {
    expect((await stale(R1)).created).toBe(0);
    expect(await staleTasks(R1)).toHaveLength(1);
    const [t] = await staleTasks(R1);
    await inTenant(R1, async (tx) => {
      await transitionTask(tx, t.id, "working");
      await transitionTask(tx, t.id, "failed", { error: "synthetic failure" });
    });
    expect((await staleTasks(R1))[0].status).toBe("failed");
    const r = await stale(R1);
    expect(r.created).toBe(0);
    expect(r.flags).toHaveLength(1);
    expect(await staleTasks(R1)).toHaveLength(1);
  });

  it("never flags an old, partly received DRAFT, RECEIVED or CLOSED PO: only 'ordered' can be stale", async () => {
    await makePo(R1, `PO-DRAFT-${run}`, 12, [["CSD-MRH-M", 10, 4]], "draft");
    await makePo(R1, `PO-CLOSED-${run}`, 12, [["CSD-MRH-M", 10, 4]], "closed");
    await makePo(R1, `PO-RECV-${run}`, 12, [["CSD-MRH-M", 10, 4]], "received");
    const r = await stale(R1);
    expect(r.created).toBe(0);
    expect(r.flags.map((f) => f.reference)).toEqual([`PO-OLD-${run}`]);
    expect((await staleTasks(R1)).map((t) => t.payload.reference)).toEqual([`PO-OLD-${run}`]);
  });

  it("never changes stock or PO state", async () => {
    const snap = () =>
      inTenant(R1, async (tx) => ({
        v: await tx.query("select sku, stock_qty from variants order by sku"),
        l: await tx.query("select po_id, variant_id, qty_ordered, qty_received from po_lines order by po_id, variant_id"),
        p: await tx.query("select reference, status from purchase_orders order by reference"),
      }));
    const before = await snap();
    await stale(R1);
    expect(await snap()).toEqual(before);
  });

  it("keeps another tenant's stale PO out of this tenant's tasks", async () => {
    await makePo(R2, `PO-R2-${run}`, 9, [["KSD-PTH-S", 4, 1]]);
    expect((await stale(R2)).created).toBe(1);
    expect((await staleTasks(R1)).map((t) => t.payload.reference)).toEqual([`PO-OLD-${run}`]);
    expect((await staleTasks(R2)).map((t) => t.payload.reference)).toEqual([`PO-R2-${run}`]);
  });
});
