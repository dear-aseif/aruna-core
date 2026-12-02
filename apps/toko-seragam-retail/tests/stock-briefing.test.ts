import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { hashPassword } from "@/server/auth/password";
import { signInWithPassword } from "@/server/auth";
import { installBriefingArchive, listBriefingsTx, loadBriefingDetailForCaller } from "@/server/briefings";
import { withTenant, type Caller, type TenantTx } from "@/server/dal";
import { closeAllPools, withTenantSession } from "@/server/db";
import { activatePlaybook } from "@/server/playbook";
import { runBriefingRoutines, setBriefingSink } from "@/server/routines";
import { seedTenant } from "@/server/seed/loader";
import { STRINGS } from "@/i18n/strings";
import { requestOwnExport } from "@/server/exports";
import { readZip } from "@/server/exports/archive";
import { listExportEntities } from "@/server/exports/registry";
import { RETAIL_STOCK_SECTION_ID } from "../src/briefing-section";
import { recordGoodsReceiptForOwner, setStockForOwner } from "../src/owner";
import { trackTenant } from "../../../tests/support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 12.6 (requirements 8.1-8.5, Property 7): the Retail briefing section, stock arithmetic over
// mixed edits and receipts, and concurrent receipts. Real database, synthetic tenants only.
// Already covered in the neighbouring files and not repeated: receipt retry (goods-receipt.test.ts
// "idempotency"), variance (goods-receipt.test.ts "variance"), follow-up field fidelity and the
// no-PO owner prompt (followup.test.ts "draft from records"), Maestro -> Stock routing (followup.test.ts).
const run = randomBytes(4).toString("hex");
const PLAYBOOK_FILE = "apps/toko-seragam-retail/playbook.json";
const PB = JSON.parse(readFileSync(PLAYBOOK_FILE, "utf8"));
const THRESHOLD = PB.thresholds.lowStock as number;
const SHOP = randomUUID(); // briefing section tenant
const ARITH = randomUUID(); // arithmetic / concurrency tenant
const SVC = randomUUID();
const sys = (tenantId: string): Caller => ({ tenantId, actor: "system", actorId: `stock-briefing-${run}` });
const inTenant = <T>(tenantId: string, work: (tx: TenantTx) => Promise<T>) => withTenant(sys(tenantId), work, "service");
const tokens = new Map<string, string>();
async function seedShop(tenantId: string, label: string) {
  trackTenant(tenantId);
  const email = `sb-${label}-${run}@toko-seragam.example`;
  const seed = await seedTenant({ key: "toko-seragam", tenantId, playbookFile: PLAYBOOK_FILE, inventoryFile: "apps/toko-seragam-retail/inventory.json", ownerEmail: email, pack: "retail" });
  tokens.set(tenantId, (await signInWithPassword(email, seed.credential!.password))!.sessionToken);
}
beforeAll(async () => {
  await seedShop(SHOP, "shop");
  await seedShop(ARITH, "arith");
  trackTenant(SVC);
  await withTenantSession(SVC, async (c) => void (await c.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [SVC, `SB svc ${run}`])), "service");
  await withTenant(sys(SVC), async (tx) => tx.insert("profiles", { email: `sb-svc-${run}@unit.example`, password_hash: await hashPassword(`pw-${randomBytes(12).toString("base64url")}`), role: "owner" }), "service");
  expect((await activatePlaybook(sys(SVC), JSON.parse(readFileSync("apps/denana-services/playbook.json", "utf8")))).ok).toBe(true);
  installBriefingArchive();
}, 180_000);
afterAll(async () => {
  setBriefingSink(null);
  await closeAllPools();
});
const variant = (t: string, sku: string) => inTenant(t, async (tx) => (await tx.query<{ id: string; stock_qty: number }>("select id, stock_qty from variants where sku = $1", [sku]))[0]);
async function makePo(t: string, lines: [string, number][], createdAt = new Date()) {
  return inTenant(t, async (tx) => {
    const supplier = await tx.insert<{ id: string }>("suppliers", { name: `Pemasok SB ${run}` });
    const reference = `PO-SB-${run}-${randomBytes(2).toString("hex")}`;
    const po = await tx.insert<{ id: string }>("purchase_orders", {
      supplier_id: supplier.id,
      reference,
      status: "ordered",
      created_at: createdAt,
    });
    const out: { lineId: string; variantId: string }[] = [];
    for (const [sku, ordered] of lines) {
      const v = (await tx.query<{ id: string }>("select id from variants where sku = $1", [sku]))[0];
      const l = await tx.insert<{ id: string }>("po_lines", { po_id: po.id, variant_id: v.id, qty_ordered: ordered });
      out.push({ lineId: l.id, variantId: v.id });
    }
    return { poId: po.id, reference, lines: out };
  });
}
// Filter by date: other briefings for these tenants (any other date) are not this test's concern.
const DATE = "2031-10-10";
const briefingOn = async (t: string, date: string) => (await inTenant(t, (tx) => listBriefingsTx(tx))).find((x) => x.date === date)!;
const lineReceived = (t: string, id: string) => inTenant(t, async (tx) => (await tx.getById<{ qty_received: number }>("po_lines", id)).qty_received);
const receiptRows = (t: string, poId: string) => inTenant(t, async (tx) => (await tx.query("select 1 from goods_receipts where po_id = $1", [poId])).length);

describe("Retail briefing section (current stock flags)", () => {
  it("lists exactly the variants at or below the threshold and the stale POs, from records, in EN and ID", async () => {
    // Created 20 calendar days (Asia/Makassar) before the run date 2031-10-10.
    const stale = await makePo(SHOP, [["RSMA-ABU-XL", 10]], new Date("2031-09-20T04:00:00Z"));
    const now = new Date("2031-10-10T12:00:00Z");
    const res = await runBriefingRoutines({ now, onlyTenantIds: [SHOP, SVC] });
    expect(res.results.map((r) => r.outcome)).toEqual(["ran", "ran"]);
    const b = await briefingOn(SHOP, DATE);
    const d = await loadBriefingDetailForCaller(sys(SHOP), b.id);
    const section = d.sections.find((s) => s.id === RETAIL_STOCK_SECTION_ID)!;
    expect(section).toBeDefined();
    const low = await inTenant(SHOP, async (tx) =>
      tx.query<{ sku: string; stock_qty: number }>("select sku, stock_qty from variants where stock_qty <= $1 order by stock_qty, sku", [THRESHOLD]),
    );
    expect(low.length).toBe(7);
    expect(section.items).toHaveLength(low.length + 1);
    for (const v of low) expect(section.items.some((i) => i.text.includes(`(${v.sku}): ${v.stock_qty} left`))).toBe(true);
    expect(section.items.some((i) => i.text.includes("KSD-PTH-M"))).toBe(false); // 8 > threshold
    expect(section.items.find((i) => i.text.includes(stale.reference))?.text).toContain("20 days");
    expect(section.summary).toBe(`7 low on stock (at or below ${THRESHOLD}), 1 overdue purchase orders.`);
    // every item links to the open Stock task the routine step created
    expect(section.items.every((i) => typeof i.taskId === "string")).toBe(true);
    // Indonesian
    await withTenant(sys(SHOP), (tx) => tx.updateById("settings", SHOP, { ui_language: "id" }, "tenant_id"));
    const id = (await loadBriefingDetailForCaller(sys(SHOP), b.id)).sections.find((s) => s.id === RETAIL_STOCK_SECTION_ID)!;
    expect(id.heading).toBe(STRINGS.id["briefings.section.retailStock"]);
    expect(id.summary).toMatch(/^7 varian stoknya menipis/);
    expect(id.items.some((i) => i.text.includes(`(${low[0].sku}): sisa ${low[0].stock_qty}`))).toBe(true);
    await withTenant(sys(SHOP), (tx) => tx.updateById("settings", SHOP, { ui_language: "en" }, "tenant_id"));
  }, 120_000);
  it("a re-run of the same date returns the stored archive unchanged, even after stock moved", async () => {
    const before = await briefingOn(SHOP, DATE);
    await setStockForOwner(tokens.get(SHOP), (await variant(SHOP, "KSD-PTH-M")).id, 0);
    await runBriefingRoutines({ now: new Date("2031-10-10T13:00:00Z"), onlyTenantIds: [SHOP] });
    const after = (await inTenant(SHOP, (tx) => listBriefingsTx(tx))).filter((x) => x.date === DATE);
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual(before);
  });
  it("a Services tenant gets no Retail section", async () => {
    const b = await briefingOn(SVC, DATE);
    const d = await loadBriefingDetailForCaller(sys(SVC), b.id);
    expect(d.sections.some((s) => s.id === RETAIL_STOCK_SECTION_ID)).toBe(false);
  });
  it("with nothing flagged the section says so explicitly", async () => {
    const { renderSections } = await import("@/server/briefings");
    const [s] = renderSections([{ id: RETAIL_STOCK_SECTION_ID, facts: { threshold: THRESHOLD, low: [], stale: [] } }], { lang: "en", timeZone: "Asia/Makassar" });
    expect(s.summary).toBe(STRINGS.en["briefings.retailStock.none"]);
    expect(s.items).toEqual([]);
  });
});

/** A small deterministic generator (no extra dependency): mulberry32. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Property 7: stock arithmetic", () => {
  it("any sequence of owner edits and receipts leaves stock = last edit + receipts since, and flags follow", async () => {
    const sku = "KSMP-PTH-M";
    const v = await variant(ARITH, sku);
    for (let seed = 1; seed <= 4; seed++) {
      const r = rng(seed);
      const po = await makePo(ARITH, [[sku, 1000]]);
      let model = (await variant(ARITH, sku)).stock_qty;
      let received = 0;
      for (let step = 0; step < 6; step++) {
        if (r() < 0.4) {
          model = Math.floor(r() * 30);
          await setStockForOwner(tokens.get(ARITH), v.id, model);
        } else {
          const qty = 1 + Math.floor(r() * 9);
          await recordGoodsReceiptForOwner(tokens.get(ARITH), { receiptId: randomUUID(), poId: po.poId, lines: [{ po_line_id: po.lines[0].lineId, qty }] });
          model += qty;
          received += qty;
        }
        expect((await variant(ARITH, sku)).stock_qty).toBe(model);
      }
      expect(await lineReceived(ARITH, po.lines[0].lineId)).toBe(received);
      const flagged = (await inTenant(ARITH, (tx) => tx.query("select 1 from variants where id = $1 and stock_qty <= $2", [v.id, THRESHOLD]))).length === 1;
      expect(flagged).toBe(model <= THRESHOLD);
    }
  }, 240_000);
  it("variance: a partial receipt is normal, an over-receipt is an anomaly, whatever the quantities", async () => {
    const r = rng(77);
    for (let i = 0; i < 6; i++) {
      const ordered = 2 + Math.floor(r() * 20);
      const qty = 1 + Math.floor(r() * 30);
      const po = await makePo(ARITH, [["RSMA-ABU-M", ordered]]);
      const res = await recordGoodsReceiptForOwner(tokens.get(ARITH), { receiptId: randomUUID(), poId: po.poId, lines: [{ po_line_id: po.lines[0].lineId, qty }] });
      expect(res.anomaly).toBe(qty > ordered);
      expect(res.lines[0].variance).toBe(qty - ordered);
      expect(res.poStatus).toBe(qty >= ordered ? "received" : "ordered");
    }
  }, 120_000);
});

describe("concurrent receipts", () => {
  it("two different receipts for the same PO line, at the same time, each apply exactly once", async () => {
    const po = await makePo(ARITH, [["CSD-MRH-M", 100]]);
    const before = (await variant(ARITH, "CSD-MRH-M")).stock_qty;
    const rec = (qty: number) => recordGoodsReceiptForOwner(tokens.get(ARITH), { receiptId: randomUUID(), poId: po.poId, lines: [{ po_line_id: po.lines[0].lineId, qty }] });
    const [a, b] = await Promise.all([rec(7), rec(11)]);
    expect([a.replayed, b.replayed]).toEqual([false, false]);
    expect((await variant(ARITH, "CSD-MRH-M")).stock_qty).toBe(before + 18);
    expect(await lineReceived(ARITH, po.lines[0].lineId)).toBe(18);
    expect(await receiptRows(ARITH, po.poId)).toBe(2);
  });
  it("two simultaneous submissions of one receipt id change stock exactly once", async () => {
    const po = await makePo(ARITH, [["CSD-MRH-L", 100]]);
    const before = (await variant(ARITH, "CSD-MRH-L")).stock_qty;
    const input = { receiptId: randomUUID(), poId: po.poId, lines: [{ po_line_id: po.lines[0].lineId, qty: 9 }] };
    const [a, b] = await Promise.all([recordGoodsReceiptForOwner(tokens.get(ARITH), input), recordGoodsReceiptForOwner(tokens.get(ARITH), input)]);
    expect([a.replayed, b.replayed].sort()).toEqual([false, true]);
    expect((await variant(ARITH, "CSD-MRH-L")).stock_qty).toBe(before + 9);
    expect(await receiptRows(ARITH, po.poId)).toBe(1);
  });
  it("receipts of two POs that share a variant, at the same time, lose no update", async () => {
    const p1 = await makePo(ARITH, [["KSD-PTH-S", 50]]);
    const p2 = await makePo(ARITH, [["KSD-PTH-S", 50]]);
    const before = (await variant(ARITH, "KSD-PTH-S")).stock_qty;
    const rec = (p: typeof p1, qty: number) => recordGoodsReceiptForOwner(tokens.get(ARITH), { receiptId: randomUUID(), poId: p.poId, lines: [{ po_line_id: p.lines[0].lineId, qty }] });
    await Promise.all([rec(p1, 4), rec(p2, 6), rec(p1, 5)]);
    expect((await variant(ARITH, "KSD-PTH-S")).stock_qty).toBe(before + 15);
  });
});

describe("export completeness for a Retail tenant (registry-driven, task 10.5 loop)", () => {
  it("every registered Retail entity is in the archive with exactly the source table's rows", async () => {
    const { archive, summary } = await requestOwnExport(tokens.get(ARITH));
    const files = new Map(readZip(archive).map((f) => [f.path, Buffer.from(f.data).toString("utf8")]));
    const retail = listExportEntities().filter((e) => e.owner === "retail");
    expect(retail.map((e) => e.name).sort()).toEqual(["goods_receipts", "po_lines", "products", "purchase_orders", "sendable_followups", "suppliers", "variants"]);
    for (const e of retail) {
      expect(files.has(`${e.name}.json`), e.name).toBe(true);
      expect(files.has(`${e.name}.csv`), e.name).toBe(true);
      const exported = JSON.parse(files.get(`${e.name}.json`)!) as { id: string }[];
      expect(exported, e.name).toHaveLength(summary.manifest[e.name]);
      const source = await inTenant(ARITH, (tx) => tx.query<{ id: string }>(`select id from ${e.table}`));
      expect(new Set(exported.map((r) => r.id)), e.name).toEqual(new Set(source.map((r) => r.id)));
    }
    // this tenant has receipts, POs and lines from the tests above, so the check is not vacuous for them
    for (const n of ["products", "variants", "suppliers", "purchase_orders", "po_lines", "goods_receipts"]) expect(summary.manifest[n], n).toBeGreaterThan(0);
  }, 120_000);
});
