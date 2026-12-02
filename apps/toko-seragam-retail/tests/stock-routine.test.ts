import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@/server/auth/password";
import { withTenant, type Caller, type TenantTx } from "@/server/dal";
import { closeAllPools, withTenantSession } from "@/server/db";
import { activatePlaybook } from "@/server/playbook";
import { ROUTINE_ACTOR_ID, runBriefingRoutines } from "@/server/routines";
import { seedTenant } from "@/server/seed/loader";
import { setStock } from "../src/stock-service";
import { LOW_STOCK_FLAGGED_AUDIT_TYPE, LOW_STOCK_TASK_KIND, STOCK_AGENT, flagLowStock } from "../src/stock-routine";
import { trackTenant } from "../../../tests/support/ledger";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 12.3 (requirement 8.2, Property 7): the stock routine flags every variant at or below the
// Playbook threshold in a Stock Task. Real database, synthetic tenants only.
const run = randomBytes(4).toString("hex");
const PLAYBOOK_FILE = "apps/toko-seragam-retail/playbook.json";
const INVENTORY_FILE = "apps/toko-seragam-retail/inventory.json";
const THRESHOLD = JSON.parse(readFileSync(PLAYBOOK_FILE, "utf8")).thresholds.lowStock as number;

const routine = (tenantId: string): Caller => ({ tenantId, actor: "system", actorId: ROUTINE_ACTOR_ID });
const R1 = randomUUID();
const R2 = randomUUID();
const SVC = randomUUID();

async function seedShop(tenantId: string, label: string) {
  trackTenant(tenantId);
  await seedTenant({
    key: "toko-seragam",
    tenantId,
    playbookFile: PLAYBOOK_FILE,
    inventoryFile: INVENTORY_FILE,
    ownerEmail: `routine-${label}-${run}@toko-seragam.example`,
    pack: "retail",
  });
}
const inTenant = <T>(tenantId: string, work: (tx: TenantTx) => Promise<T>) => withTenant(routine(tenantId), work, "service");
const variantId = (tenantId: string, sku: string) => inTenant(tenantId, async (tx) => (await tx.query<{ id: string }>("select id from variants where sku = $1", [sku]))[0].id);
const setQty = (tenantId: string, sku: string, qty: number) =>
  inTenant(tenantId, async (tx) => void (await setStock(tx, await variantId(tenantId, sku), qty, "owner_edit")));
const stockTasks = (tenantId: string) =>
  inTenant(tenantId, (tx) =>
    tx.query<{ id: string; title: string; origin: string; agent: string; status: string; created_by: string; payload: Record<string, unknown> }>(
      "select id, title, origin, agent, status, created_by, payload from tasks where agent = 'stock' order by payload->>'sku'",
    ),
  );
const lowSkus = (tenantId: string) =>
  inTenant(tenantId, async (tx) => (await tx.query<{ sku: string }>("select sku from variants where stock_qty <= $1 order by sku", [THRESHOLD])).map((r) => r.sku));

beforeAll(async () => {
  await seedShop(R1, "one");
  await seedShop(R2, "two");
  // A Services tenant (Denana Playbook): the routine must not touch it.
  trackTenant(SVC);
  await withTenantSession(SVC, async (c) => void (await c.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [SVC, `Routine svc ${run}`])), "service");
  await withTenant(routine(SVC), async (tx) => tx.insert("profiles", { email: `routine-svc-${run}@unit.example`, password_hash: await hashPassword(`pw-${randomBytes(12).toString("base64url")}`), role: "owner" }), "service");
  expect((await activatePlaybook(routine(SVC), JSON.parse(readFileSync("apps/denana-services/playbook.json", "utf8")))).ok).toBe(true);
}, 180_000);
afterAll(async () => {
  await closeAllPools();
});

describe("threshold boundary", () => {
  it("flags variants below and at the threshold, not above", async () => {
    expect(THRESHOLD).toBeGreaterThan(0);
    await setQty(R1, "KSD-PTH-S", THRESHOLD - 1);
    await setQty(R1, "KSD-PTH-M", THRESHOLD);
    await setQty(R1, "KSD-PTH-L", THRESHOLD + 1);
    const expected = await lowSkus(R1);
    expect(expected).toContain("KSD-PTH-S");
    expect(expected).toContain("KSD-PTH-M");
    expect(expected).not.toContain("KSD-PTH-L");

    const r = await inTenant(R1, (tx) => flagLowStock(tx));
    expect(r).toMatchObject({ applicable: true, threshold: THRESHOLD });
    expect(r.flags.map((f) => f.sku).sort()).toEqual(expected);
    expect(r.created).toBe(expected.length);

    const tasks = await stockTasks(R1);
    expect(tasks.map((t) => t.payload.sku)).toEqual(expected);
    const byS = tasks.find((t) => t.payload.sku === "KSD-PTH-S")!;
    const byM = tasks.find((t) => t.payload.sku === "KSD-PTH-M")!;
    expect(byS.payload).toMatchObject({ kind: LOW_STOCK_TASK_KIND, stock_qty: THRESHOLD - 1, threshold: THRESHOLD });
    expect(byM.payload.stock_qty).toBe(THRESHOLD);
    expect(tasks.some((t) => t.payload.sku === "KSD-PTH-L")).toBe(false);
  });

  it("creates each task through the pipeline: routine origin, Stock agent, Queued, routine actor", async () => {
    for (const t of await stockTasks(R1)) {
      expect(t).toMatchObject({ origin: "routine", agent: STOCK_AGENT, status: "queued", created_by: ROUTINE_ACTOR_ID });
      expect(t.title).toContain(String(t.payload.sku));
    }
  });
});

describe("audit entries", () => {
  it("writes task.created per task and one summary entry, in the tenant, by the system actor", async () => {
    const tasks = await stockTasks(R1);
    const rows = await inTenant(R1, async (tx) => ({
      created: await tx.query<{ task_id: string; actor: string; actor_id: string; payload: { origin: string; agent: string } }>(
        "select task_id, actor, actor_id, payload from audit_log where type = 'task.created' and payload->>'agent' = 'stock'",
      ),
      summary: await tx.query<{ actor: string; payload: { threshold: number; flagged: number; created: number; skus: string[] } }>(
        "select actor, payload from audit_log where type = $1",
        [LOW_STOCK_FLAGGED_AUDIT_TYPE],
      ),
    }));
    expect(rows.created.map((a) => a.task_id).sort()).toEqual(tasks.map((t) => t.id).sort());
    for (const a of rows.created) expect(a).toMatchObject({ actor: "system", actor_id: ROUTINE_ACTOR_ID, payload: { origin: "routine", agent: "stock" } });
    expect(rows.summary).toHaveLength(1);
    expect(rows.summary[0].payload).toMatchObject({ threshold: THRESHOLD, flagged: tasks.length, created: tasks.length });
    expect(rows.summary[0].payload.skus).toEqual(tasks.map((t) => t.payload.sku));
  });
});

describe("idempotency", () => {
  it("a repeated run creates no duplicate and writes no further audit", async () => {
    const before = await stockTasks(R1);
    const auditBefore = await inTenant(R1, async (tx) => (await tx.query("select 1 from audit_log")).length);
    const r = await inTenant(R1, (tx) => flagLowStock(tx));
    expect(r.created).toBe(0);
    expect(r.flags.map((f) => f.taskId).sort()).toEqual(before.map((t) => t.id).sort());
    expect(await stockTasks(R1)).toEqual(before);
    expect(await inTenant(R1, async (tx) => (await tx.query("select 1 from audit_log")).length)).toBe(auditBefore);
  });

  it("two overlapping runs create exactly one task per variant", async () => {
    await setQty(R1, "CSD-MRH-M", 0);
    const before = (await stockTasks(R1)).length;
    await Promise.all([inTenant(R1, (tx) => flagLowStock(tx)), inTenant(R1, (tx) => flagLowStock(tx))]);
    const after = await stockTasks(R1);
    expect(after.length).toBe(before + 1);
    expect(after.filter((t) => t.payload.sku === "CSD-MRH-M")).toHaveLength(1);
  });

  it("a variant that rises above the threshold keeps its open task; a newly low variant gets its own", async () => {
    await setQty(R1, "KSD-PTH-S", THRESHOLD + 5);
    await setQty(R1, "KSD-PTH-L", THRESHOLD);
    const before = await stockTasks(R1);
    const r = await inTenant(R1, (tx) => flagLowStock(tx));
    expect(r.flags.map((f) => f.sku)).not.toContain("KSD-PTH-S");
    expect(r.flags.filter((f) => f.created).map((f) => f.sku)).toEqual(["KSD-PTH-L"]);
    expect((await stockTasks(R1)).length).toBe(before.length + 1);
  });
});

describe("pack and tenant isolation", () => {
  it("does nothing for a tenant without the Retail pack", async () => {
    const r = await inTenant(SVC, (tx) => flagLowStock(tx));
    expect(r).toEqual({ applicable: false, threshold: null, flags: [], created: 0 });
    expect(await inTenant(SVC, async (tx) => (await tx.query("select 1 from tasks")).length)).toBe(0);
  });

  it("flagging one tenant leaves another's tasks and audit untouched, and uses that tenant's own stock", async () => {
    expect(await stockTasks(R2)).toEqual([]);
    await setQty(R2, "KSD-PTH-S", THRESHOLD);
    const r = await inTenant(R2, (tx) => flagLowStock(tx));
    expect(r.flags.map((f) => f.sku).sort()).toEqual(await lowSkus(R2));
    const r1Ids = new Set((await stockTasks(R1)).map((t) => t.id));
    const r2Tasks = await stockTasks(R2);
    expect(r2Tasks.length).toBeGreaterThan(0);
    for (const t of r2Tasks) expect(r1Ids.has(t.id)).toBe(false);
  });
});

describe("shared routine engine", () => {
  it("runs the stock step for Retail tenants only, inside the briefing run", async () => {
    // R2 already has tasks from above; add one new low variant so the engine run has work to do.
    await setQty(R2, "CSD-MRH-M", 1);
    const before = (await stockTasks(R2)).length;
    const now = new Date("2031-09-10T12:00:00Z"); // evening in any Indonesian timezone: past the briefing time
    const res = await runBriefingRoutines({ now, onlyTenantIds: [R2, SVC] });
    expect(res.results.map((x) => x.outcome)).toEqual(["ran", "ran"]);
    const after = await stockTasks(R2);
    expect(after.length).toBe(before + 1);
    expect(after.filter((t) => t.payload.sku === "CSD-MRH-M")).toHaveLength(1);
    const audit = await inTenant(R2, (tx) => tx.query<{ payload: { steps: string[]; schedule_date: string } }>("select payload from audit_log where type = 'routine.briefing_run'"));
    expect(audit.find((a) => a.payload.schedule_date === "2031-09-10")?.payload.steps).toEqual(["retail.low_stock"]);
    expect(await inTenant(SVC, async (tx) => (await tx.query("select 1 from tasks where agent = 'stock'")).length)).toBe(0);
    const svcAudit = await inTenant(SVC, (tx) => tx.query<{ payload: { steps: string[]; schedule_date: string } }>("select payload from audit_log where type = 'routine.briefing_run'"));
    expect(svcAudit.find((a) => a.payload.schedule_date === "2031-09-10")?.payload.steps).toEqual([]);
  });
});
