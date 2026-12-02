import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "@/server/packs"; // the composition point registers the Booking flow and its approval handler
import { approveTask, getActionHandler, rejectTask } from "@/server/approvals";
import { describeBoardError } from "@/server/board";
import { withTenant, type Caller } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { createModelGateway } from "@/server/gateway";
import { seedTenant } from "@/server/seed/loader";
import { readTask, type TaskRow } from "@/server/tasks";
import { ApprovalExpiredError } from "@/server/tasks";
import { createFakeAdapter } from "../../../tests/support/fake-adapter";
import { trackTenant } from "../../../tests/support/ledger";
import { BOOKING_ACTION_TYPE } from "../src/booking-draft";
import { NO_REASON_GIVEN, SlotTakenError } from "../src/booking-approval";
import { createBookingRequest } from "../src/booking-request";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 13.4: approval outcomes of the booking confirmation. Real database, synthetic tenant, fake provider adapter
// (the model only reviews wording; it never decides anything). The raced property test is task 13.5's.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 }); // the database is remote; every step is a round trip
const run = randomBytes(4).toString("hex");
const TENANT = randomUUID();
const owner: Caller = { tenantId: TENANT, actor: "owner", actorId: `owner-13-4-${run}` };
const sys: Caller = { tenantId: TENANT, actor: "system", actorId: `test-13-4-${run}` };
const inTenant = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant(sys, work, "service");
const OK = { kind: "success", text: JSON.stringify({ verdict: "ok", issues: [] }) } as const;
const task = (id: string) => inTenant((tx) => tx.getById<TaskRow>("tasks", id));
/** Facial Dasar, 60 minutes. Times are Asia/Makassar (UTC+8). Each test uses its own day. */
async function pending(customerName: string, requestedAt: string) {
  const r = await createBookingRequest(owner, { customerName, treatment: "Facial Dasar", requestedAt, note: null }, "direct", async () => createModelGateway(createFakeAdapter(OK)));
  expect(r.execution).toMatchObject({ status: "pending_approval" });
  return { id: r.created.id, revision: (await task(r.created.id)).payload_revision };
}
const rowsOf = (id: string) => inTenant((tx) => tx.query<{ id: string; status: string; reject_reason: string | null; customer_name: string; starts_at: Date; ends_at: Date }>("select * from bookings where task_id = $1", [id]));
const auditTypes = async (id: string) => (await inTenant((tx) => tx.query<{ type: string }>("select type from audit_log where task_id = $1 order by seq", [id]))).map((e) => e.type);
const confirmedCount = () => inTenant(async (tx) => Number((await tx.query<{ n: string }>("select count(*) as n from bookings where status = 'confirmed'"))[0].n));
beforeAll(async () => {
  trackTenant(TENANT);
  await seedTenant({ key: "denana", tenantId: TENANT, playbookFile: "apps/denana-services/playbook.json", ownerEmail: `booking-approval-${run}@denana.example`, pack: "services", slug: `appr-${run}` });
}, 120_000);
afterAll(async () => {
  await closeAllPools();
});
describe("registration", () => {
  it("the booking action has an approval handler with a reject hook, no payment spec and no expiry canceller", () => {
    const h = getActionHandler(BOOKING_ACTION_TYPE)!;
    expect(h).toMatchObject({ gated: true });
    expect(h.execute).toBeTypeOf("function");
    expect(h.onReject).toBeTypeOf("function");
    expect(h.payment).toBeUndefined(); // C3: no payment state is ever touched
    expect(h.cancel).toBeUndefined();
  });
});
describe("approval confirms the booking", () => {
  it("creates exactly one confirmed row for exactly that task, and the row, task state and audit entries agree", async () => {
    const { id, revision } = await pending("Contoh Setuju", "2032-01-05T10:00");
    expect(await rowsOf(id)).toHaveLength(0); // no row before the decision
    const r = await approveTask(owner, id, revision);
    expect(r).toMatchObject({ decision: "approved", executed: true, task: { status: "done" } });
    const rows = await rowsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "confirmed", reject_reason: null, customer_name: "Contoh Setuju" });
    expect(rows[0].starts_at.toISOString()).toBe("2032-01-05T02:00:00.000Z");
    expect(rows[0].ends_at.toISOString()).toBe("2032-01-05T03:00:00.000Z");
    expect(r.result).toMatchObject({ bookingId: rows[0].id, status: "confirmed" });
    expect((await task(id)).status).toBe("done");
    const types = await auditTypes(id);
    expect(types).toEqual(expect.arrayContaining(["services.booking_confirmed", "approval.decision"]));
    const entry = (await inTenant((tx) => tx.query<{ payload: Record<string, unknown>; actor_id: string }>("select payload, actor_id from audit_log where task_id = $1 and type = 'services.booking_confirmed'", [id])))[0];
    expect(entry.payload).toMatchObject({ booking_id: rows[0].id, revision });
    expect(entry.actor_id).toBe(owner.actorId);
    // C3: the table has no payment column, and approval moved no money state.
    expect(Object.keys(rows[0])).not.toEqual(expect.arrayContaining(["paid", "payment_status"]));
  });
  it("a replayed approval executes nothing, creates no second row and no second confirmation entry", async () => {
    const { id, revision } = await pending("Contoh Ulang", "2032-01-06T10:00");
    await approveTask(owner, id, revision);
    const again = await approveTask(owner, id, revision);
    expect(again).toMatchObject({ decision: "approved", executed: false });
    expect(await rowsOf(id)).toHaveLength(1);
    expect((await auditTypes(id)).filter((t) => t === "services.booking_confirmed")).toHaveLength(1);
  });
});
describe("rejection records the rejection and its reason", () => {
  it("creates one rejected row carrying the owner's reason, with the task Rejected and the entries together", async () => {
    const { id } = await pending("Contoh Tolak", "2032-01-07T10:00");
    const r = await rejectTask(owner, id, "  Studio tutup hari itu  ");
    expect(r).toMatchObject({ decision: "rejected", task: { status: "rejected" } });
    const rows = await rowsOf(id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: "rejected", reject_reason: "Studio tutup hari itu", customer_name: "Contoh Tolak" });
    expect(await auditTypes(id)).toEqual(expect.arrayContaining(["services.booking_rejected", "approval.decision"]));
    expect(await confirmedCountFor(id)).toBe(0);
  });
  it("a rejection without a typed reason stores the fixed no-reason text (the column requires one)", async () => {
    const { id } = await pending("Contoh Tanpa Alasan", "2032-01-08T10:00");
    await rejectTask(owner, id);
    expect((await rowsOf(id))[0]).toMatchObject({ status: "rejected", reject_reason: NO_REASON_GIVEN });
  });
  it("a rejected request does not block the slot", async () => {
    const a = await pending("Contoh A", "2032-01-09T10:00");
    await rejectTask(owner, a.id, "Bentrok");
    const b = await pending("Contoh B", "2032-01-09T10:00");
    expect(await approveTask(owner, b.id, b.revision)).toMatchObject({ executed: true });
  });
});
async function confirmedCountFor(id: string) {
  return (await rowsOf(id)).filter((r) => r.status === "confirmed").length;
}
describe("re-validation at approval", () => {
  it("a slot taken by another confirmation meanwhile is refused cleanly: nothing is confirmed, the task stays Pending Approval, the refusal is audited", async () => {
    const a = await pending("Contoh Pertama", "2032-02-03T10:00");
    const b = await pending("Contoh Kedua", "2032-02-03T10:30"); // both passed the Checker: nothing was confirmed yet
    await approveTask(owner, a.id, a.revision);
    const before = await confirmedCount();
    const err = await approveTask(owner, b.id, b.revision).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(SlotTakenError);
    expect(describeBoardError(err)).toEqual({ status: 409, code: "slot_taken" });
    expect(await confirmedCount()).toBe(before);
    expect(await rowsOf(b.id)).toHaveLength(0);
    const t = await task(b.id);
    expect(t.status).toBe("pending_approval");
    expect(t.payload_revision).toBe(b.revision);
    const types = await auditTypes(b.id);
    expect(types).not.toContain("services.booking_confirmed");
    const blocked = (await inTenant((tx) => tx.query<{ payload: Record<string, unknown> }>("select payload from audit_log where task_id = $1 and type = 'approval.decision'", [b.id])))[0].payload;
    expect(blocked).toMatchObject({ decision: "approve", outcome: "blocked", revision: b.revision });
    expect(String(blocked.reason)).toMatch(/taken by another confirmed booking/);
    // The owner can still reject it, and that records the rejection.
    await rejectTask(owner, b.id, "Slot sudah terisi");
    expect((await rowsOf(b.id))[0]).toMatchObject({ status: "rejected", reject_reason: "Slot sudah terisi" });
  });
  it("a confirmation that is back-to-back with an existing one is allowed (half-open intervals)", async () => {
    const a = await pending("Contoh Awal", "2032-02-04T10:00");
    const b = await pending("Contoh Lanjut", "2032-02-04T11:00");
    await approveTask(owner, a.id, a.revision);
    expect(await approveTask(owner, b.id, b.revision)).toMatchObject({ executed: true });
  });
  it("the exclusion constraint backstop: an overlapping confirmation committing during the approval surfaces as the same clean refusal", async () => {
    const b = await pending("Contoh Balapan", "2032-02-05T10:00");
    const treatment = await inTenant(async (tx) => (await tx.query<{ id: string }>("select id from treatments where name = 'Facial Dasar'"))[0]);
    let release!: () => void;
    let inserted!: () => void;
    const gate = new Promise<void>((r) => (release = r));
    const insertedP = new Promise<void>((r) => (inserted = r));
    // An uncommitted conflicting confirmation: the approval's pre-check cannot see it, its insert must wait for it.
    const holder = inTenant(async (tx) => {
      await tx.insert("bookings", { customer_name: "Pesaing", treatment_id: treatment.id, starts_at: "2032-02-05T02:00:00Z", ends_at: "2032-02-05T03:00:00Z", status: "confirmed" });
      inserted();
      await gate;
    });
    await insertedP;
    const approving = approveTask(owner, b.id, b.revision).catch((e: unknown) => e);
    await new Promise((r) => setTimeout(r, 400));
    release();
    await holder;
    const err = await approving;
    expect(err).toBeInstanceOf(SlotTakenError);
    expect(await rowsOf(b.id)).toHaveLength(0);
    expect((await task(b.id)).status).toBe("pending_approval");
  });
});
describe("no row without a decision", () => {
  it("an Expired request task leaves no booking row", async () => {
    const { id, revision } = await pending("Contoh Kedaluwarsa", "2032-03-01T10:00");
    await inTenant((tx) => tx.query("update tasks set approval_expires_at = now() - interval '1 minute' where id = $1", [id]));
    await expect(approveTask(owner, id, revision)).rejects.toBeInstanceOf(ApprovalExpiredError);
    expect((await readTask(owner, id)).status).toBe("expired");
    expect(await rowsOf(id)).toHaveLength(0);
  });
  it("a Failed request task leaves no booking row", async () => {
    // Use the overlap path of 13.3: a request that overlaps a confirmed booking ends visibly Failed.
    const treatment = await inTenant(async (tx) => (await tx.query<{ id: string }>("select id from treatments where name = 'Facial Dasar'"))[0]);
    await inTenant((tx) => tx.insert("bookings", { customer_name: "Pelanggan Contoh", treatment_id: treatment.id, starts_at: "2032-03-02T02:30:00Z", ends_at: "2032-03-02T03:30:00Z", status: "confirmed" }));
    const r = await createBookingRequest(owner, { customerName: "Contoh Gagal", treatment: "Facial Dasar", requestedAt: "2032-03-02T10:00", note: null }, "direct", async () => createModelGateway(createFakeAdapter(OK)));
    expect(r.execution).toMatchObject({ status: "failed" });
    expect(await rowsOf(r.created.id)).toHaveLength(0);
  });
});
