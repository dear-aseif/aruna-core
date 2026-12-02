import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "@/server/packs"; // the composition point registers the Services flow, approval handler and briefing section
import { approveTask, rejectTask } from "@/server/approvals";
import { signInWithPassword } from "@/server/auth/service";
import { installBriefingArchive, listBriefingsTx, loadBriefingDetailForCaller, renderSections } from "@/server/briefings";
import { withTenant, type Caller } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { requestOwnExport } from "@/server/exports";
import { readZip } from "@/server/exports/archive";
import { listExportEntities } from "@/server/exports/registry";
import { createModelGateway } from "@/server/gateway";
import { runBriefingRoutines, setBriefingSink } from "@/server/routines";
import { seedTenant } from "@/server/seed/loader";
import type { TaskRow } from "@/server/tasks";
import { STRINGS } from "@/i18n/strings";
import { createFakeAdapter } from "../../../tests/support/fake-adapter";
import { trackTenant } from "../../../tests/support/ledger";
import { SERVICES_BOOKINGS_SECTION_ID } from "../src/briefing-section";
import { bookingRules, noOverlapRule, intervalsOverlap } from "../src/booking-draft";
import { SlotTakenError } from "../src/booking-approval";
import { createBookingRequest } from "../src/booking-request";
import { handleIntakePost } from "../src/intake-http";
import { createRateLimiter } from "../src/intake";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 13.5 (requirements 7.1-7.5, Property 6): the Services briefing section and the pack tests that
// 13.1-13.4 did not already hold. Real database, synthetic tenants only, fake provider adapter.
//
// Already covered elsewhere and NOT repeated here (10.5 / 12.6 pattern):
//   overlap, database-backed (flag before Pending Approval, back-to-back, requested/rejected rows do not block, past slot): booking-draft.test.ts "overlap rule (Property 6)"
//   intake/simulate equivalence on {type, pack, payload, initial status, agent}: intake.test.ts "simulate and intake create the identical task"
//   rejection records its reason, no-reason text, expired/failed leave no row, re-validation refusal, replay: booking-approval.test.ts
//   Maestro -> Booking routing end to end (also asserted below as a group-close check): booking-draft.test.ts "Maestro routing to the Booking specialist"
// PENDING REQUEST = an OPEN booking-request TASK (not yet decided), founder decision A: no 'requested' booking rows exist.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 180_000 });
const run = randomBytes(4).toString("hex");
const SVC = randomUUID();
const RETAIL = randomUUID();
const SLUG = `brief-${run}`;
const owner: Caller = { tenantId: SVC, actor: "owner", actorId: `owner-13-5-${run}` };
const sys = (tenantId: string): Caller => ({ tenantId, actor: "system", actorId: `test-13-5-${run}` });
const inTenant = <T,>(tenantId: string, work: Parameters<typeof withTenant<T>>[1]) => withTenant(sys(tenantId), work, "service");
const svc = <T,>(work: Parameters<typeof withTenant<T>>[1]) => inTenant(SVC, work);
const OK = { kind: "success", text: JSON.stringify({ verdict: "ok", issues: [] }) } as const;
const okGateway = async () => createModelGateway(createFakeAdapter(OK));
const task = (id: string) => svc((tx) => tx.getById<TaskRow>("tasks", id));
const rowsOf = (id: string) => svc((tx) => tx.query<{ id: string; status: string; reject_reason: string | null }>("select id, status, reject_reason from bookings where task_id = $1", [id]));
/** Facial Dasar, 60 minutes, Asia/Makassar (UTC+8). */
async function pending(customerName: string, requestedAt: string) {
  const r = await createBookingRequest(owner, { customerName, treatment: "Facial Dasar", requestedAt, note: null }, "direct", okGateway);
  expect(r.execution).toMatchObject({ status: "pending_approval" });
  return { id: r.created.id, revision: (await task(r.created.id)).payload_revision };
}
let ownerEmail = "";
let ownerPassword = "";
beforeAll(async () => {
  trackTenant(SVC);
  trackTenant(RETAIL);
  ownerEmail = `svc-brief-${run}@denana.example`;
  ownerPassword = (await seedTenant({ key: "denana", tenantId: SVC, playbookFile: "apps/denana-services/playbook.json", ownerEmail, pack: "services", slug: SLUG })).credential!.password;
  await seedTenant({ key: "toko-seragam", tenantId: RETAIL, playbookFile: "apps/toko-seragam-retail/playbook.json", inventoryFile: "apps/toko-seragam-retail/inventory.json", ownerEmail: `svc-brief-r-${run}@toko-seragam.example`, pack: "retail" });
  installBriefingArchive();
}, 240_000);
afterAll(async () => {
  setBriefingSink(null);
  await closeAllPools();
});

// ---------------------------------------------------------------------------------------------
describe("Services briefing section (today's confirmed bookings and open requests)", () => {
  const DATE = "2033-04-12";
  const briefingOn = async (t: string, date: string) => (await inTenant(t, (tx) => listBriefingsTx(tx))).find((x) => x.date === date)!;
  const sectionOf = async (lang?: "en" | "id") => {
    if (lang) await svc((tx) => tx.updateById("settings", SVC, { ui_language: lang }, "tenant_id"));
    const b = await briefingOn(SVC, DATE);
    return (await loadBriefingDetailForCaller(sys(SVC), b.id)).sections.find((s) => s.id === SERVICES_BOOKINGS_SECTION_ID)!;
  };
  let openTaskId = "";
  let decidedTaskId = "";
  it("lists the confirmed bookings of the tenant's business date and the open requests, from records", async () => {
    // Local (Asia/Makassar) times. 00:30 on the 12th is the 11th in UTC; 00:30 on the 13th is the 12th in UTC.
    // Only the business date counts, so exactly the first two are "today".
    const morning = await pending("Contoh Pagi", "2033-04-12T00:30");
    const midday = await pending("Contoh Siang", "2033-04-12T10:00");
    const tomorrow = await pending("Contoh Besok", "2033-04-13T00:30");
    for (const p of [morning, midday, tomorrow]) await approveTask(owner, p.id, p.revision);
    const rejected = await pending("Contoh Ditolak", "2033-04-12T15:00");
    await rejectTask(owner, rejected.id, "Studio tutup");
    decidedTaskId = rejected.id;
    const open = await pending("Contoh Menunggu", "2033-04-20T09:00"); // Pending Approval: undecided
    openTaskId = open.id;
    const res = await runBriefingRoutines({ now: new Date("2033-04-12T01:00:00Z"), onlyTenantIds: [SVC, RETAIL] });
    expect(res.results.map((r) => r.outcome)).toEqual(["ran", "ran"]);
    const section = await sectionOf("en");
    expect(section).toBeDefined();
    const openNow = await svc((tx) => tx.query<{ id: string }>("select id from tasks where payload->>'kind' = 'booking_request' and status in ('queued','working','in_review','pending_approval','failed')"));
    expect(openNow.map((t) => t.id)).toContain(open.id);
    expect(section.summary).toBe(`2 confirmed bookings today, ${openNow.length} requests waiting for a decision.`);
    const texts = section.items.map((i) => i.text);
    expect(texts[0]).toBe("00:30-01:30: Contoh Pagi, Facial Dasar");
    expect(texts[1]).toBe("10:00-11:00: Contoh Siang, Facial Dasar");
    expect(texts.some((t) => t.includes("Contoh Besok") && t.startsWith("00:30"))).toBe(false); // the 13th, local
    expect(texts.some((t) => t.includes("Contoh Ditolak"))).toBe(false); // decided: not pending, not confirmed
    const pendingItem = section.items.find((i) => i.taskId === open.id)!;
    expect(pendingItem.text).toContain("Contoh Menunggu");
    expect(pendingItem.text).toContain("Pending Approval"); // the status label from the strings table
    expect(section.items.some((i) => i.taskId === rejected.id)).toBe(false);
  });
  it("renders in Indonesian from the same stored facts", async () => {
    const section = await sectionOf("id");
    expect(section.heading).toBe(STRINGS.id["briefings.section.servicesBookings" as keyof typeof STRINGS.id]);
    expect(section.summary).toMatch(/^2 booking terkonfirmasi hari ini, \d+ permintaan menunggu keputusan\.$/);
    expect(section.items.find((i) => i.taskId === openTaskId)!.text).toMatch(/^Permintaan dari Contoh Menunggu untuk Facial Dasar pada /);
    await svc((tx) => tx.updateById("settings", SVC, { ui_language: "en" }, "tenant_id"));
  });
  it("a re-run of the same date returns the stored archive unchanged, even after a request was decided", async () => {
    const before = await briefingOn(SVC, DATE);
    const stored = (await loadBriefingDetailForCaller(sys(SVC), before.id)).sections.find((s) => s.id === SERVICES_BOOKINGS_SECTION_ID)!;
    await rejectTask(owner, openTaskId, "Berubah pikiran");
    await runBriefingRoutines({ now: new Date("2033-04-12T05:00:00Z"), onlyTenantIds: [SVC] });
    const after = (await svc((tx) => listBriefingsTx(tx))).filter((x) => x.date === DATE);
    expect(after).toHaveLength(1);
    expect(after[0]).toEqual(before);
    const again = (await loadBriefingDetailForCaller(sys(SVC), before.id)).sections.find((s) => s.id === SERVICES_BOOKINGS_SECTION_ID)!;
    expect(again).toEqual(stored); // the archive still shows the request that was open when it was made
    expect(decidedTaskId).not.toBe("");
  });
  it("a Retail tenant gets no Services section", async () => {
    const b = await briefingOn(RETAIL, DATE);
    const d = await loadBriefingDetailForCaller(sys(RETAIL), b.id);
    expect(d.sections.some((s) => s.id === SERVICES_BOOKINGS_SECTION_ID)).toBe(false);
  });
  it("with nothing confirmed and nothing open the section says so explicitly", () => {
    const [s] = renderSections([{ id: SERVICES_BOOKINGS_SECTION_ID, facts: { confirmed: [], pending: [] } }], { lang: "en", timeZone: "Asia/Makassar" });
    expect(s.summary).toBe(STRINGS.en["briefings.servicesBookings.none" as keyof typeof STRINGS.en]);
    expect(s.items).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
/** A small deterministic generator (no extra dependency): mulberry32. */
function rng(seed: number) {
  return () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe("Property 6: overlap detection (pure rule, generated)", () => {
  /** **Validates: Requirements 7.2, 7.3** */
  it("a request is flagged exactly when a CONFIRMED booking strictly overlaps it; back-to-back and non-confirmed rows never block", () => {
    const r = rng(6);
    const T0 = Date.parse("2034-01-01T00:00:00Z");
    const MIN = 60_000;
    const iso = (m: number) => new Date(T0 + m * MIN).toISOString();
    const statuses = ["confirmed", "requested", "rejected"] as const;
    let flagged = 0;
    let touching = 0;
    for (let i = 0; i < 400; i++) {
      const start = Math.floor(r() * 600);
      const len = 15 + Math.floor(r() * 120);
      const bookings = Array.from({ length: Math.floor(r() * 6) }, (_, n) => {
        const touch = r() < 0.3; // force back-to-back cases
        const bs = touch ? (r() < 0.5 ? start + len : start - (15 + Math.floor(r() * 90))) : Math.floor(r() * 700);
        const bl = touch && bs < start ? start - bs : 15 + Math.floor(r() * 120);
        return { id: `b${n}`, status: statuses[Math.floor(r() * 3)], starts_at: iso(bs), ends_at: iso(bs + bl), s: bs, e: bs + bl };
      });
      const expected = bookings.filter((b) => b.status === "confirmed" && start < b.e && b.s < start + len).map((b) => b.id);
      const out = noOverlapRule.check({ fields: { starts_at: iso(start), ends_at: iso(start + len) }, sources: { bookings } });
      expect(out.map((a) => a.message.match(/booking (b\d+)/)![1]).sort(), `case ${i}`).toEqual(expected.sort());
      if (expected.length) flagged++;
      if (bookings.some((b) => b.status === "confirmed" && (b.e === start || b.s === start + len))) touching++;
      // the pure interval function agrees with the rule
      for (const b of bookings) expect(intervalsOverlap(start, start + len, b.s, b.e)).toBe(start < b.e && b.s < start + len);
    }
    expect(flagged).toBeGreaterThan(20); // the generator exercises both outcomes
    expect(touching).toBeGreaterThan(20);
  });
  it("the overlap rule is part of the registered Services rule set", () => {
    expect(bookingRules).toContain(noOverlapRule);
  });
});

// ---------------------------------------------------------------------------------------------
describe("confirmation flow end to end (Requirement 7.1-7.4)", () => {
  it("public intake -> draft -> check -> approve -> confirmed, with the task path and audit trail recorded", async () => {
    const res = await handleIntakePost(
      SLUG,
      new Request("http://x/api", { method: "POST", body: JSON.stringify({ customerName: "Contoh Alur", treatment: "Facial Dasar", requestedAt: "2033-06-01T10:00", note: null }) }),
      { limiter: createRateLimiter({ limit: 1000, windowMs: 60_000 }), gatewayFor: okGateway },
    );
    expect(res.status).toBe(201);
    const t = (await svc((tx) => tx.query<TaskRow>("select * from tasks where origin = 'intake' and payload->>'customer_name' = 'Contoh Alur'")))[0];
    expect(t).toMatchObject({ agent: "booking", status: "pending_approval" });
    // draft: facts rendered from records
    expect(t.payload).toMatchObject({ fields: { customer: "Contoh Alur", treatment: "Facial Dasar", starts_at: "2033-06-01T02:00:00.000Z", ends_at: "2033-06-01T03:00:00.000Z" } });
    expect(await rowsOf(t.id)).toHaveLength(0); // no row before the owner decides
    const path = (await svc((tx) => tx.query<{ payload: { to?: string } }>("select payload from audit_log where task_id = $1 and type = 'task.transition' order by seq", [t.id]))).map((e) => e.payload.to);
    expect(path).toEqual(["working", "in_review", "pending_approval"]);
    const token = (await signInWithPassword(ownerEmail, ownerPassword))!.sessionToken;
    expect(token).toBeTruthy();
    const done = await approveTask(owner, t.id, t.payload_revision);
    expect(done).toMatchObject({ decision: "approved", executed: true, task: { status: "done" } });
    const rows = await rowsOf(t.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "confirmed", reject_reason: null });
  });
  it("a rejection through the same flow records the rejection and its reason (detail in booking-approval.test.ts)", async () => {
    const p = await pending("Contoh Alur Tolak", "2033-06-02T10:00");
    await rejectTask(owner, p.id, "Terapis berhalangan");
    expect(await rowsOf(p.id)).toEqual([expect.objectContaining({ status: "rejected", reject_reason: "Terapis berhalangan" })]);
  });
});

// ---------------------------------------------------------------------------------------------
describe("concurrent approvals for the same slot (Property 6, Requirement 7.3)", () => {
  const confirmedAt = (startsAt: string) => svc(async (tx) => Number((await tx.query<{ n: string }>("select count(*) as n from bookings where status = 'confirmed' and starts_at = $1", [startsAt]))[0].n));
  it("two requests for overlapping slots, both Pending Approval, approved at the same moment: exactly one booking ends confirmed, the loser is refused cleanly", async () => {
    const day = "2033-07-01";
    const a = await pending("Contoh Balap A", `${day}T10:00`);
    const b = await pending("Contoh Balap B", `${day}T10:30`); // overlaps A; both passed the Checker because nothing was confirmed yet
    const before = await svc(async (tx) => Number((await tx.query<{ n: string }>("select count(*) as n from bookings where status = 'confirmed'"))[0].n));
    const [ra, rb] = await Promise.allSettled([approveTask(owner, a.id, a.revision), approveTask(owner, b.id, b.revision)]);
    const outcomes = [ra, rb];
    expect(outcomes.filter((o) => o.status === "fulfilled")).toHaveLength(1);
    const loser = outcomes.find((o) => o.status === "rejected") as PromiseRejectedResult;
    expect(loser.reason).toBeInstanceOf(SlotTakenError); // clean refusal, not an unhandled constraint error
    const winnerIsA = ra.status === "fulfilled";
    const [winner, lost] = winnerIsA ? [a, b] : [b, a];
    expect(await rowsOf(winner.id)).toEqual([expect.objectContaining({ status: "confirmed" })]);
    expect(await rowsOf(lost.id)).toHaveLength(0);
    expect((await task(winner.id)).status).toBe("done");
    const lostTask = await task(lost.id);
    expect(lostTask.status).toBe("pending_approval"); // untouched: the owner can still reject it
    expect(lostTask.payload_revision).toBe(lost.revision);
    const total = await svc(async (tx) => Number((await tx.query<{ n: string }>("select count(*) as n from bookings where status = 'confirmed'"))[0].n));
    expect(total).toBe(before + 1);
  });
  it("two requests for the identical slot raced: still exactly one confirmed row at that start time", async () => {
    const a = await pending("Contoh Sama A", "2033-07-02T10:00");
    const b = await pending("Contoh Sama B", "2033-07-02T10:00");
    const settled = await Promise.allSettled([approveTask(owner, a.id, a.revision), approveTask(owner, b.id, b.revision)]);
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(1);
    expect((settled.find((s) => s.status === "rejected") as PromiseRejectedResult).reason).toBeInstanceOf(SlotTakenError);
    expect(await confirmedAt("2033-07-02T02:00:00Z")).toBe(1);
  });
  it("the same approval submitted twice at once confirms one booking (idempotent)", async () => {
    const a = await pending("Contoh Dobel", "2033-07-03T10:00");
    const [x, y] = await Promise.all([approveTask(owner, a.id, a.revision), approveTask(owner, a.id, a.revision)]);
    expect([x.executed, y.executed].sort()).toEqual([false, true]);
    expect(await rowsOf(a.id)).toHaveLength(1);
    expect(await confirmedAt("2033-07-03T02:00:00Z")).toBe(1);
  });
  it("repeated races over generated offsets never leave two overlapping confirmed bookings", async () => {
    const r = rng(13);
    for (let i = 0; i < 3; i++) {
      const minute = Math.floor(r() * 50); // second request starts 0-49 minutes after the first: always overlaps a 60-minute slot
      const day = `2033-08-0${i + 1}`;
      const a = await pending(`Contoh Acak A${i}`, `${day}T10:00`);
      const b = await pending(`Contoh Acak B${i}`, `${day}T10:${String(minute).padStart(2, "0")}`);
      await Promise.allSettled([approveTask(owner, a.id, a.revision), approveTask(owner, b.id, b.revision)]);
      const n = await svc(async (tx) =>
        Number((await tx.query<{ n: string }>("select count(*) as n from bookings where status = 'confirmed' and starts_at >= $1::date and starts_at < $1::date + interval '1 day'", [day]))[0].n),
      );
      expect(n).toBe(1);
    }
  });
});

// ---------------------------------------------------------------------------------------------
describe("group-close checks", () => {
  it("export completeness (registry-driven, 10.5 loop): the Services tenant's archive holds the bookings and treatments files (design §2.9) with exactly the source rows", async () => {
    const token = (await signInWithPassword(ownerEmail, ownerPassword))!.sessionToken;
    const { archive, summary } = await requestOwnExport(token);
    const files = new Map(readZip(archive).map((f) => [f.path, Buffer.from(f.data).toString("utf8")]));
    const services = listExportEntities().filter((e) => e.owner === "services");
    expect(services.map((e) => e.name).sort()).toEqual(["bookings", "treatments"]);
    for (const e of services) {
      expect(files.has(`${e.name}.json`), e.name).toBe(true);
      expect(files.has(`${e.name}.csv`), e.name).toBe(true);
      const exported = JSON.parse(files.get(`${e.name}.json`)!) as { id: string }[];
      expect(exported, e.name).toHaveLength(summary.manifest[e.name]);
      const source = await svc((tx) => tx.query<{ id: string }>(`select id from ${e.table}`));
      expect(new Set(exported.map((x) => x.id)), e.name).toEqual(new Set(source.map((x) => x.id)));
    }
    expect(summary.manifest.bookings).toBeGreaterThan(0);
    expect(summary.manifest.treatments).toBeGreaterThan(0);
    // reported for the group-close note
    console.info("export entities (all owners):", listExportEntities().map((e) => `${e.owner ?? "core"}:${e.name}`).join(", "));
  });
});
