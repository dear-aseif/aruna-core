import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { signInWithPassword } from "@/server/auth/service";
import { withTenant, type Caller } from "@/server/dal";
import { closeAllPools, getPool, lookupIntakeTenant } from "@/server/db";
import { createModelGateway } from "@/server/gateway";
import { seedTenant, type SeedTenant } from "@/server/seed/loader";
import { createFakeAdapter } from "../../../tests/support/fake-adapter";
import { trackTenant } from "../../../tests/support/ledger";
import {
  BOOKING_REQUEST_KIND,
  InvalidBookingRequestError,
  bookingRequestSignature,
  createBookingRequest,
  parseBookingRequest,
} from "../src/booking-request";
import { handleIntakeGet, handleIntakePost } from "../src/intake-http";
import { INTAKE_LIMITS, IntakeClosedError, IntakeNotFoundError, IntakeRateLimitedError, createRateLimiter, intakeLimiter, loadIntakePage, submitIntake } from "../src/intake";
import { loadBookings, simulateBookingRequest } from "../src/owner";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 13.2: the public intake (design amendment #19), the tenant-status check of pack checklist item x
// (amendment #17), and the simulate/intake equivalence of founder decision C. Real database, synthetic tenants only.
const run = randomBytes(4).toString("hex");
const SLUG_A = `intake-a-${run}`;
const SLUG_B = `intake-b-${run}`;
const A = randomUUID();
const B = randomUUID();
const seedFor = (tenantId: string, slug: string, label: string): SeedTenant => ({
  key: "denana",
  tenantId,
  playbookFile: "apps/denana-services/playbook.json",
  ownerEmail: `intake-${label}-${run}@denana.example`,
  pack: "services",
  slug,
});
const sys = (tenantId: string): Caller => ({ tenantId, actor: "system", actorId: `test-intake-${run}` });
const inTenant = <T,>(tenantId: string, work: Parameters<typeof withTenant<T>>[1]) => withTenant(sys(tenantId), work, "service");
const fakeGateway = async () => createModelGateway(createFakeAdapter());
/** A limiter generous enough to stay out of the way of tests that are not about rate limiting. */
const free = () => createRateLimiter({ limit: 1000, windowMs: 60_000 });
const opts = () => ({ limiter: free(), gatewayFor: fakeGateway });
const GOOD = { customerName: "Contoh Pelanggan", treatment: "Facial Dasar", requestedAt: "2031-03-04T10:30", note: "Kulit sensitif" };
type TaskRec = { id: string; title: string; origin: string; agent: string; status: string; payload: Record<string, unknown>; created_by: string; tenant_id: string };
const tasksOf = (tenantId: string) => inTenant(tenantId, (tx) => tx.query<TaskRec>("select id, title, origin, agent, status, payload, created_by, tenant_id from tasks order by created_at, id"));
const auditTypes = (tenantId: string, taskId: string) =>
  inTenant(tenantId, (tx) => tx.query<{ type: string; actor: string; actor_id: string; payload: Record<string, unknown> }>("select type, actor, actor_id, payload from audit_log where task_id = $1 order by created_at, seq", [taskId]));
/** A task as created: its row, with the status it had at creation (the `from` of its first transition). */
async function asCreated(tenantId: string, taskId: string) {
  const row = (await tasksOf(tenantId)).find((t) => t.id === taskId)!;
  const first = (await auditTypes(tenantId, taskId)).find((e) => e.type === "task.transition");
  return { row, initialStatus: String(first?.payload.from ?? row.status) };
}
let ownerPassword = "";
beforeAll(async () => {
  trackTenant(A);
  trackTenant(B);
  ownerPassword = (await seedTenant(seedFor(A, SLUG_A, "a"))).credential!.password;
  await seedTenant(seedFor(B, SLUG_B, "b"));
  // A treatment that exists only in tenant B.
  await inTenant(B, (tx) => tx.insert("treatments", { name: `Hanya B ${run}`, duration_minutes: 30, price: 1000 }));
}, 180_000);
afterAll(async () => {
  await closeAllPools();
});
describe("slug lookup and the page data", () => {
  it("the seeded Denana tenant carries the slug 'denana' (founder decision D)", async () => {
    expect(await lookupIntakeTenant("denana")).toMatchObject({ tenantId: "5eed0000-0000-4000-8000-00000000d3a1", activePack: "services", status: "active" });
  });
  it("the lookup function returns only tenant id, business name, active pack and status", async () => {
    const r = await getPool("app").query("select * from aruna_intake_lookup($1)", [SLUG_A]);
    expect(r.fields.map((f) => f.name)).toEqual(["tenant_id", "business_name", "active_pack", "status"]);
    expect(r.rowCount).toBe(1);
  });
  it("page data is the business name, the language and that tenant's treatments only", async () => {
    const page = await loadIntakePage(SLUG_A);
    expect(Object.keys(page).sort()).toEqual(["businessName", "language", "treatments"]);
    expect(page.treatments.map((t) => t.name)).toContain("Facial Dasar");
    expect(page.treatments.map((t) => t.name)).not.toContain(`Hanya B ${run}`);
    expect(Object.keys(page.treatments[0]).sort()).toEqual(["durationMinutes", "name", "price"]);
  });
});
describe("a submission", () => {
  it("creates exactly one booking-request task with server-set fields; smuggled fields are discarded", async () => {
    const before = (await tasksOf(A)).length;
    const smuggled = { ...GOOD, tenant_id: B, tenantId: B, origin: "maestro", status: "done", agent: "stock", created_by: "owner", payload: { kind: "x" }, id: randomUUID() };
    await submitIntake(SLUG_A, smuggled, opts());
    const after = await tasksOf(A);
    expect(after).toHaveLength(before + 1);
    const t = after[after.length - 1];
    expect(t).toMatchObject({ tenant_id: A, origin: "intake", agent: "booking", created_by: `intake:${SLUG_A}` });
    // The request record itself; the executor's draft (action_type, fields) is added by task 13.3 and tested in booking-draft.test.ts.
    const { action_type: _a, fields: _f, ...requestRecord } = t.payload;
    expect(requestRecord).toEqual({
      kind: BOOKING_REQUEST_KIND,
      customer_name: GOOD.customerName,
      treatment_id: expect.any(String),
      treatment_name: "Facial Dasar",
      duration_minutes: 60,
      requested_at: "2031-03-04T02:30:00.000Z", // 10:30 in Asia/Makassar (UTC+8)
      note: GOOD.note,
    });
    expect((await asCreated(A, t.id)).initialStatus).toBe("queued");
    expect(await tasksOf(B)).toEqual(expect.not.arrayContaining([expect.objectContaining({ id: t.id })]));
  });
  it("runs the executor in the request: the execution attempt is recorded (the draft is covered in booking-draft.test.ts)", async () => {
    const t = (await tasksOf(A)).find((x) => x.origin === "intake")!;
    const types = (await auditTypes(A, t.id)).map((e) => `${e.type}${e.payload.action ? `:${e.payload.action}` : ""}`);
    expect(types).toContain("task.created");
    expect(types).toContain("agent.action:attempt_started");
  });
  it("whitelists the fields: unknown keys are dropped by the parser, and the note is optional", () => {
    expect(parseBookingRequest({ ...GOOD, note: undefined, evil: 1, status: "done" })).toEqual({ customerName: GOOD.customerName, treatment: GOOD.treatment, requestedAt: GOOD.requestedAt, note: null });
    expect(() => parseBookingRequest({ ...GOOD, requestedAt: "2031-02-31T10:00" })).toThrow(InvalidBookingRequestError);
    expect(() => parseBookingRequest({ ...GOOD, customerName: "  " })).toThrow(InvalidBookingRequestError);
    expect(() => parseBookingRequest("not an object")).toThrow(InvalidBookingRequestError);
  });
  it("refuses an unknown or malformed slug and writes nothing", async () => {
    const before = (await tasksOf(A)).length;
    for (const slug of [`nope-${run}`, "Not A Slug", "", "a".repeat(80), "denana' or '1'='1"]) {
      await expect(submitIntake(slug, GOOD, opts())).rejects.toBeInstanceOf(IntakeNotFoundError);
      await expect(loadIntakePage(slug)).rejects.toBeInstanceOf(IntakeNotFoundError);
    }
    expect(await tasksOf(A)).toHaveLength(before);
  });
  it("refuses a treatment from another tenant and writes nothing", async () => {
    const before = (await tasksOf(A)).length;
    await expect(submitIntake(SLUG_A, { ...GOOD, treatment: `Hanya B ${run}` }, opts())).rejects.toMatchObject({ fields: ["treatment"] });
    await expect(submitIntake(SLUG_A, { ...GOOD, treatment: "Tidak Ada" }, opts())).rejects.toBeInstanceOf(InvalidBookingRequestError);
    expect(await tasksOf(A)).toHaveLength(before);
    expect((await tasksOf(B)).filter((t) => t.origin === "intake")).toHaveLength(0);
  });
});
describe("tenant-status check (pack checklist item x, amendment #17)", () => {
  it("a deactivated tenant's intake refuses submissions with its own check, and its page", async () => {
    const T = randomUUID();
    const slug = `intake-d-${run}`;
    trackTenant(T);
    await seedTenant(seedFor(T, slug, "d"));
    await submitIntake(slug, GOOD, opts()); // accepted while active
    const before = (await tasksOf(T)).length;
    await inTenant(T, (tx) => tx.query("update tenants set status = 'deactivated' where id = $1", [T]));
    // The endpoint's own error, not the database write guard's: the refusal comes before anything is written.
    await expect(submitIntake(slug, GOOD, opts())).rejects.toBeInstanceOf(IntakeClosedError);
    await expect(loadIntakePage(slug)).rejects.toBeInstanceOf(IntakeClosedError);
    const res = await handleIntakePost(slug, new Request("http://x/api", { method: "POST", body: JSON.stringify(GOOD) }), opts());
    expect(res.status).toBe(404);
    expect(await res.json()).toEqual({ error: "not_found" }); // same answer as an unknown slug
    expect(await tasksOf(T)).toHaveLength(before);
  });
  it("a tenant that is not active yet refuses too", async () => {
    const T = randomUUID();
    const slug = `intake-i-${run}`;
    trackTenant(T);
    await seedTenant(seedFor(T, slug, "i"));
    await inTenant(T, (tx) => tx.query("update tenants set status = 'inactive' where id = $1", [T]));
    await expect(submitIntake(slug, GOOD, opts())).rejects.toBeInstanceOf(IntakeClosedError);
  });
});
describe("size and rate limits", () => {
  const post = (slug: string, body: BodyInit, headers: Record<string, string> = {}, o = opts()) =>
    handleIntakePost(slug, new Request("http://x/api", { method: "POST", body, headers }), o);
  it("an oversized body is refused with 413 and writes nothing (declared length and streamed)", async () => {
    const before = (await tasksOf(A)).length;
    const big = JSON.stringify({ ...GOOD, note: "x".repeat(INTAKE_LIMITS.maxBodyBytes) });
    const declared = await post(SLUG_A, big, { "content-length": String(big.length) });
    expect(declared.status).toBe(413);
    const stream = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(new TextEncoder().encode(big));
        c.close();
      },
    });
    const streamed = await handleIntakePost(SLUG_A, new Request("http://x/api", { method: "POST", body: stream, duplex: "half" } as RequestInit), opts());
    expect(streamed.status).toBe(413);
    // A note over its own field limit, inside the body limit, is invalid input.
    const longNote = await post(SLUG_A, JSON.stringify({ ...GOOD, note: "y".repeat(600) }));
    expect(longNote.status).toBe(400);
    expect(await tasksOf(A)).toHaveLength(before);
  });
  it("submissions are limited per slug and the limit lifts when the window passes", async () => {
    let now = 1_000_000;
    const limiter = createRateLimiter({ limit: 3, windowMs: 60_000, now: () => now });
    const o = { limiter, gatewayFor: fakeGateway };
    const before = (await tasksOf(A)).length;
    for (let i = 0; i < 3; i++) await submitIntake(SLUG_A, GOOD, o);
    await expect(submitIntake(SLUG_A, GOOD, o)).rejects.toBeInstanceOf(IntakeRateLimitedError);
    expect(await tasksOf(A)).toHaveLength(before + 3); // the refused one wrote nothing
    const res = await post(SLUG_A, JSON.stringify(GOOD), {}, o);
    expect(res.status).toBe(429);
    expect(Number(res.headers.get("retry-after"))).toBeGreaterThan(0);
    // Another slug has its own budget.
    await submitIntake(SLUG_B, GOOD, o);
    now += 61_000;
    await submitIntake(SLUG_A, GOOD, o);
  });
  it("the process-wide limiter is the contract's: 10 submissions per slug per 10 minutes", () => {
    expect(INTAKE_LIMITS).toMatchObject({ maxPerWindow: 10, windowMs: 600_000, maxBodyBytes: 4096 });
    const key = `limiter-probe-${run}`;
    for (let i = 0; i < 10; i++) expect(intakeLimiter.hit(key)).toBe(0);
    expect(intakeLimiter.hit(key)).toBeGreaterThan(0);
  });
});
describe("the response contains no private data", () => {
  it("success is exactly { ok: true }; GET returns only the public page data; errors carry only a code", async () => {
    const ok = await handleIntakePost(SLUG_A, new Request("http://x/api", { method: "POST", body: JSON.stringify(GOOD) }), opts());
    expect(ok.status).toBe(201);
    expect(await ok.json()).toEqual({ ok: true });
    const page = await handleIntakeGet(SLUG_A);
    const text = JSON.stringify(await page.json());
    for (const secret of [A, B, `intake:${SLUG_A}`, GOOD.customerName, "task", "booking_request", `Hanya B ${run}`]) expect(text).not.toContain(secret);
    const bad = await handleIntakePost(SLUG_A, new Request("http://x/api", { method: "POST", body: JSON.stringify({ ...GOOD, treatment: "Tidak Ada" }) }), opts());
    expect(await bad.json()).toEqual({ error: "invalid_input", fields: ["treatment"] });
    const gone = await handleIntakeGet(`nope-${run}`);
    expect(gone.status).toBe(404);
    expect(await gone.json()).toEqual({ error: "not_found" });
  });
});
describe("simulate and intake create the identical task (founder decision C)", () => {
  it("match on {type, pack, payload, initial status, agent}; origin and actor differ by design", async () => {
    const owner = await signInWithPassword(`intake-a-${run}@denana.example`, ownerPassword);
    expect(owner).not.toBeNull();
    const token = owner!.sessionToken;
    const beforeIds = new Set((await tasksOf(A)).map((t) => t.id));
    await submitIntake(SLUG_A, GOOD, opts());
    const sim = await simulateBookingRequest(token, GOOD, fakeGateway);
    const fresh = (await tasksOf(A)).filter((t) => !beforeIds.has(t.id));
    expect(fresh).toHaveLength(2);
    const viaIntake = await asCreated(A, fresh.find((t) => t.origin === "intake")!.id);
    const viaSimulate = await asCreated(A, sim.task.id);
    const sig = (c: typeof viaIntake) => bookingRequestSignature({ payload: c.row.payload, agent: c.row.agent, status: c.initialStatus as never });
    expect(sig(viaSimulate)).toEqual(sig(viaIntake));
    expect(sig(viaIntake)).toMatchObject({ type: BOOKING_REQUEST_KIND, pack: "services", agent: "booking", initialStatus: "queued" });
    expect(viaSimulate.row.title).toBe(viaIntake.row.title);
    // By design: origin and actor.
    expect(viaIntake.row).toMatchObject({ origin: "intake", created_by: `intake:${SLUG_A}` });
    expect(viaSimulate.row).toMatchObject({ origin: "direct", created_by: owner!.context.userId });
    expect((await auditTypes(A, viaIntake.row.id)).find((e) => e.type === "task.created")).toMatchObject({ actor: "system" });
    expect((await auditTypes(A, viaSimulate.row.id)).find((e) => e.type === "task.created")).toMatchObject({ actor: "owner" });
    // Same pipeline path: both ran an execution attempt in the request.
    for (const c of [viaIntake, viaSimulate]) expect((await auditTypes(A, c.row.id)).some((e) => e.payload.action === "attempt_started")).toBe(true);
  });
  it("simulate refuses a non-owner session and another tenant's treatment", async () => {
    await expect(simulateBookingRequest(undefined, GOOD, fakeGateway)).rejects.toThrow();
    const owner = await signInWithPassword(`intake-a-${run}@denana.example`, ownerPassword);
    await expect(simulateBookingRequest(owner!.sessionToken, { ...GOOD, treatment: `Hanya B ${run}` }, fakeGateway)).rejects.toBeInstanceOf(InvalidBookingRequestError);
  });
  it("the Bookings read model lists the request as pending and offers the treatments", async () => {
    const owner = await signInWithPassword(`intake-a-${run}@denana.example`, ownerPassword);
    const model = await loadBookings(owner!.sessionToken);
    expect(model.treatments.map((t) => t.name)).toContain("Facial Dasar");
    expect(model.confirmedToday).toEqual([]);
    expect(model.pending.length).toBeGreaterThan(0);
    expect(model.pending[0]).toMatchObject({ customerName: GOOD.customerName, treatment: "Facial Dasar" });
  });
  it("createBookingRequest exposes the task as created (Queued) before the executor ran", async () => {
    const r = await createBookingRequest(sys(A), parseBookingRequest(GOOD), "intake", fakeGateway);
    expect(r.created.status).toBe("queued");
  });
});
