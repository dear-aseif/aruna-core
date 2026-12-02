import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { listBriefingsTx, loadBriefingDetailForCaller, storeBriefing } from "@/server/briefings";
import { withTenant, type Caller, type TenantTx } from "@/server/dal";
import { closeAllPools, withTenantSession } from "@/server/db";
import { activatePlaybook } from "@/server/playbook";
import { CORE_SECTION_IDS } from "@/server/routines";
import { SEED_TENANTS } from "@/server/seed/loader";
import { HISTORY_DAYS, HISTORY_KEY_FIELD, addDays, parseHistorySpec, planDay, seedHistory, weekdayOf, windowDates, type HistorySpec } from "@/server/seed/history";
import { trackTenant } from "../support/ledger";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 14.2: seed history (founder decision B). The first describe is pure. The second needs the database
// and uses SYNTHETIC tenants only (never the two seeded tenants); it runs only after the cron-pause signal.
const load = (f: string) => parseHistorySpec(JSON.parse(readFileSync(f, "utf8")));
const SPEC_FILES = SEED_TENANTS.map((t) => [t.key, t.historyFile!] as const);

describe("seed history: files and plan (no database)", () => {
  it("exactly two seed tenants, each with a history file in its application folder", () => {
    expect(SEED_TENANTS).toHaveLength(2);
    for (const t of SEED_TENANTS) expect(t.historyFile).toMatch(new RegExp(`^apps/[a-z-]+/history\\.json$`));
    expect(new Set(SEED_TENANTS.map((t) => t.historyFile)).size).toBe(2);
  });

  it.each(SPEC_FILES)("%s history file parses, is synthetic, and every rejected item has a reason", (_k, file) => {
    const spec = load(file);
    expect(spec.outcomes.rejected.items.every((i) => (i.reasons?.length ?? 0) > 0)).toBe(true);
    expect(readFileSync(file, "utf8")).not.toMatch(/password|secret|token|api[_-]?key|postgres(ql)?:\/\/|\b\d{8,}\b/i);
  });

  it("rejects a history file with a rejected item that has no reason", () => {
    const raw = JSON.parse(readFileSync(SPEC_FILES[0][1], "utf8"));
    delete raw.outcomes.rejected.items[0].reasons;
    expect(() => parseHistorySpec(raw)).toThrow(/reasons/);
  });

  it("the window is the 14 days before today and never includes today", () => {
    const w = windowDates("2032-05-12");
    expect(w).toHaveLength(HISTORY_DAYS);
    expect(w[0]).toBe("2032-04-28");
    expect(w[w.length - 1]).toBe("2032-05-11");
    expect(w).not.toContain("2032-05-12");
    expect(addDays("2032-03-01", -1)).toBe("2032-02-29");
    expect(weekdayOf("2032-05-12")).toBe("wed");
  });

  it.each(SPEC_FILES)("%s: planning is deterministic, modest, inside opening hours and has reasons for rejections", (_k, file) => {
    const spec: HistorySpec = load(file);
    const hours = { open: "07:30", close: "14:00" }; // the shortest opening day of the two Playbooks
    let all = 0;
    let rejected = 0;
    for (const date of windowDates("2032-05-12")) {
      const a = planDay(spec, "k", date, hours, 15);
      expect(planDay(spec, "k", date, hours, 15)).toEqual(a);
      expect(a.length).toBeLessThanOrEqual(3);
      expect(new Set(a.map((p) => p.key)).size).toBe(a.length);
      for (const p of a) {
        expect(p.createdSec).toBeGreaterThanOrEqual(7.5 * 3600);
        expect(p.createdSec + p.endedAfterSec).toBeLessThan(14 * 3600);
        expect(p.endedAfterSec).toBeGreaterThan(0);
        if (p.outcome === "rejected") {
          rejected++;
          expect(p.reason).toBeTruthy();
          expect(p.endedAfterSec).toBeLessThan(p.deadlineAfterSec!); // decided before the deadline
        }
        if (p.outcome === "expired") expect(p.endedAfterSec).toBeGreaterThan(p.deadlineAfterSec!);
        if (p.outcome === "done") expect(p.deadlineAfterSec).toBeNull();
      }
      all += a.length;
    }
    expect(all).toBeGreaterThan(14); // a believable amount for two weeks, not a handful
    expect(all).toBeLessThanOrEqual(14 * 3);
    expect(rejected).toBeGreaterThan(0);
  });
});

const run = randomBytes(4).toString("hex");
const TZ = "Asia/Makassar";
const NOW = new Date("2032-05-12T02:00:00Z"); // Wed 12 May 2032, 10:00 in Makassar: today = 2032-05-12
const TODAY = "2032-05-12";
const mkCaller = (): Caller => ({ tenantId: randomUUID(), actor: "owner", actorId: randomUUID() });
const A = mkCaller();
const B = mkCaller();
const operator = (c: Caller): Caller => ({ ...c, actor: "operator", actorId: `hist-operator-${run}` });
const system = (c: Caller): Caller => ({ ...c, actor: "system", actorId: `hist-system-${run}` });

async function provision(c: Caller, name: string, file: string) {
  trackTenant(c.tenantId);
  await withTenantSession(c.tenantId, async (cl) => void (await cl.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [c.tenantId, `Hist ${name} ${run}`])), "service");
  const doc = JSON.parse(readFileSync(file, "utf8"));
  doc.business.name = `${name} ${run} (synthetic)`;
  expect((await activatePlaybook(operator(c), doc)).ok).toBe(true);
  await withTenant(system(c), (tx) => tx.insert("profiles", { email: `hist-${name}-${run}@unit.example`, password_hash: "x", role: "owner" }), "service");
}

const counts = (c: Caller) =>
  withTenant(system(c), async (tx) => ({
    tasks: (await tx.query<{ n: number }>("select count(*)::int as n from tasks"))[0].n,
    briefings: (await tx.query<{ n: number }>("select count(*)::int as n from briefings"))[0].n,
    audit: (await tx.query<{ n: number }>("select count(*)::int as n from audit_log"))[0].n,
  }));
const spec = () => load("apps/denana-services/history.json");

// Slow shared remote database: per-test timeout of 120 s for this file only (no global config change).
// Tenants are tracked in the fixture ledger BEFORE they are created, so the global teardown removes them
// even when a test times out or fails.
describe("seed history: written through the service paths (database)", { timeout: 120_000 }, () => {
  beforeAll(async () => {
    await provision(A, "denana", "apps/denana-services/playbook.json");
    await provision(B, "denana-b", "apps/denana-services/playbook.json");
  }, 120_000);
  afterAll(async () => {
    await closeAllPools();
  });

  let first: Awaited<ReturnType<typeof seedHistory>>;
  it("first run writes tasks and briefings for past business days only, never today", async () => {
    first = await seedHistory(A.tenantId, "denana", spec(), { now: NOW });
    expect(first).toMatchObject({ from: "2032-04-28", to: "2032-05-11", tasksExisting: 0, tasksCompleted: 0, briefingsExisting: 0 });
    const open = windowDates(TODAY).filter((d) => weekdayOf(d) !== "sun");
    expect(first.briefingsInserted).toBe(open.length);
    expect(first.tasksInserted).toBeGreaterThan(14);
    await withTenant(system(A), async (tx) => {
      const tasks = await tx.query<{ status: string; d: string; key: string; hour: number }>(
        `select status, ((created_at at time zone $1)::date)::text as d, payload->>'${HISTORY_KEY_FIELD}' as key, extract(hour from created_at at time zone $1)::int as hour from tasks`,
        [TZ],
      );
      expect(tasks).toHaveLength(first.tasksInserted);
      for (const t of tasks) {
        expect(["done", "rejected", "expired"]).toContain(t.status);
        expect(t.d < TODAY && weekdayOf(t.d) !== "sun").toBe(true);
        expect(t.hour).toBeGreaterThanOrEqual(9); // Denana opens at 09:00
        expect(t.hour).toBeLessThan(15);
      }
      const perDay = new Map<string, number>();
      for (const t of tasks) perDay.set(t.d, (perDay.get(t.d) ?? 0) + 1);
      expect(Math.max(...perDay.values())).toBeLessThanOrEqual(3);
      const bs = await listBriefingsTx(tx);
      expect(bs.map((b) => b.date).sort()).toEqual(open);
      expect(bs.some((b) => b.date >= TODAY)).toBe(false);
    });
  });

  it("every task has the audit entries of the real flow; rejections carry the owner's reason and identity", async () => {
    await withTenant(system(A), async (tx) => {
      const rows = await tx.query<{ id: string; status: string }>("select id, status from tasks");
      for (const t of rows) {
        const h = await tx.query<{ type: string; actor: string; actor_id: string; payload: Record<string, unknown> }>("select type, actor, actor_id, payload from audit_log where task_id = $1 order by created_at, seq", [t.id]);
        const types = h.map((e) => e.type);
        expect(types[0]).toBe("task.created");
        expect(types.filter((x) => x === "task.transition").length).toBeGreaterThanOrEqual(t.status === "done" ? 3 : 4);
        if (t.status === "rejected") {
          const d = h.find((e) => e.type === "approval.decision")!;
          expect(d.actor).toBe("owner");
          expect(d.actor_id).toMatch(/^[0-9a-f-]{36}$/); // the owner's stable profile id
          expect(String(d.payload.reason).length).toBeGreaterThan(3);
          expect(d.payload.decision).toBe("reject");
        }
        if (t.status === "expired") expect(types).toContain("task.actions_cancelled");
      }
      expect(rows.some((r) => r.status === "rejected") && rows.some((r) => r.status === "expired") && rows.some((r) => r.status === "done")).toBe(true);
    });
  });

  it("seeded briefings pass the per-fact fidelity assertions (stored and rendered facts equal the task rows)", async () => {
    const lookup = (tx: TenantTx, id: string) => tx.getById<{ title: string; status: string; updated_at: Date }>("tasks", id);
    const bs = await withTenant(system(A), (tx) => listBriefingsTx(tx));
    expect(bs.length).toBeGreaterThan(0);
    for (const b of bs) {
      const y = b.sections.find((s) => s.id === CORE_SECTION_IDS.yesterdayOutcomes)!.facts as { date: string; done: number; rejected: number; expired: number; tasks: { id: string; title: string; status: string }[] };
      const p = b.sections.find((s) => s.id === CORE_SECTION_IDS.pendingApprovals)!.facts as { count: number; tasks: unknown[] };
      expect(y.date).toBe(addDays(b.date, -1));
      await withTenant(system(A), async (tx) => {
        // The listed tasks are exactly the terminal tasks that ended on the previous local day.
        const source = await tx.query<{ id: string }>(
          "select id from tasks where status in ('done','rejected','expired') and ((updated_at at time zone $1)::date)::text = $2 order by id",
          [TZ, y.date],
        );
        expect(y.tasks.map((t) => t.id).sort()).toEqual(source.map((s) => s.id).sort());
        for (const t of y.tasks) {
          const row = await lookup(tx, t.id);
          expect([t.title, t.status]).toEqual([row.title, row.status]);
        }
        for (const s of ["done", "rejected", "expired"] as const) expect(y[s]).toBe(y.tasks.filter((t) => t.status === s).length);
        // Nothing was pending at the briefing instant.
        expect(p.count).toBe(0);
        expect(p.tasks).toEqual([]);
      });
      const d = await loadBriefingDetailForCaller({ ...system(A), actor: "owner" }, b.id);
      const ys = d.sections.find((s) => s.id === CORE_SECTION_IDS.yesterdayOutcomes)!;
      expect(ys.items).toHaveLength(y.tasks.length);
      if (y.tasks.length) expect(ys.summary).toBe(`${y.done} done, ${y.rejected} rejected, ${y.expired} expired.`);
      for (const t of y.tasks) expect(ys.items.find((i) => i.taskId === t.id)!.text).toBe(`${t.title}: ${{ done: "Done", rejected: "Rejected", expired: "Expired" }[t.status]}`);
      expect(d.sections.find((s) => s.id === CORE_SECTION_IDS.pendingApprovals)!.summary).toBe("Nothing is waiting for your approval.");
    }
    // Some briefing actually has outcomes to state.
    expect(bs.some((b) => (b.sections[0].facts as { tasks: unknown[] }).tasks.length > 0)).toBe(true);
  });

  it("a second run is a no-op: nothing inserted, no overwrite, no duplicate audit entries", async () => {
    const before = await counts(A);
    const snap = await withTenant(system(A), async (tx) => ({
      tasks: await tx.query("select id, status, title, created_at, updated_at, approval_expires_at from tasks order by id"),
      briefings: await tx.query("select id, date::text, sections, created_at from briefings order by date"),
    }));
    const second = await seedHistory(A.tenantId, "denana", spec(), { now: NOW });
    expect(second).toMatchObject({ tasksInserted: 0, tasksCompleted: 0, briefingsInserted: 0, tasksExisting: first.tasksInserted, briefingsExisting: first.briefingsInserted });
    expect(await counts(A)).toEqual(before);
    const after = await withTenant(system(A), async (tx) => ({
      tasks: await tx.query("select id, status, title, created_at, updated_at, approval_expires_at from tasks order by id"),
      briefings: await tx.query("select id, date::text, sections, created_at from briefings order by date"),
    }));
    expect(after).toEqual(snap);
    const summaries = await withTenant(system(A), (tx) => tx.query("select 1 from audit_log where type = 'seed.history_written'"));
    expect(summaries).toHaveLength(1);
  });

  it("an existing (live) briefing is never rewritten, and no tasks are added to the day it did not see", async () => {
    // A live briefing for Tue 2032-05-04 exists first (as the cron would have stored it).
    const live = await withTenant(system(B), async (tx) => {
      const r = await storeBriefing(tx, { scheduleDate: "2032-05-04", sections: [{ id: CORE_SECTION_IDS.pendingApprovals, facts: { count: 0, tasks: [] } }] });
      return r.briefing;
    });
    const r = await seedHistory(B.tenantId, "denana-b", spec(), { now: NOW });
    expect(r.tasksSkippedDays).toBeGreaterThanOrEqual(1);
    await withTenant(system(B), async (tx) => {
      const row = await tx.getById<{ id: string; sections: unknown; created_at: Date }>("briefings", live.id);
      expect(row.sections).toEqual(live.sections);
      expect(row.created_at).toEqual(live.createdAt);
      const monday = await tx.query("select 1 from tasks where ((created_at at time zone $1)::date)::text = '2032-05-03'", [TZ]);
      expect(monday).toHaveLength(0); // the live briefing for 05-04 never saw 05-03 tasks
    });
    expect(r.briefingsExisting).toBe(1);
    expect(await seedHistory(B.tenantId, "denana-b", spec(), { now: NOW })).toMatchObject({ tasksInserted: 0, briefingsInserted: 0 });
  });

  it("never creates a tenant: an unknown tenant id fails and leaves nothing behind", async () => {
    const ghost = randomUUID();
    await expect(seedHistory(ghost, "ghost", spec(), { now: NOW })).rejects.toThrow();
    const n = await withTenantSession(ghost, async (c) => (await c.query("select count(*)::int as n from tenants where id = $1", [ghost])).rows[0].n, "service");
    expect(n).toBe(0);
  });
});
