import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import "@/server/packs"; // the composition point registers the Booking flow
import { listSpecialistsForPack, getSpecialist } from "@/server/agents";
import { signInWithPassword } from "@/server/auth/service";
import { specialistForCommand } from "@/server/chat/routing";
import { sendChatMessage, loadChat } from "@/server/chat";
import { getCheckerPack } from "@/server/checker";
import { getActionType } from "@/server/checker/registry";
import { withTenant, type Caller } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { createModelGateway } from "@/server/gateway";
import { getAgentExecutor } from "@/server/runtime/executors";
import { seedTenant } from "@/server/seed/loader";
import type { TaskRow } from "@/server/tasks";
import { createFakeAdapter } from "../../../tests/support/fake-adapter";
import { trackTenant } from "../../../tests/support/ledger";
import { BOOKING_ACTION_TYPE, bookingRules, formatSlot, intervalsOverlap, renderConfirmation } from "../src/booking-draft";
import { BOOKING_KEYWORDS } from "../src/booking-agent";
import { createBookingRequest, parseBookingRequest } from "../src/booking-request";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 13.3: the Booking agent's confirmation draft and the deterministic overlap rule. Real database,
// synthetic tenant, fake provider adapter (review only: no draft fact ever comes from a model).
const run = randomBytes(4).toString("hex");
const TENANT = randomUUID();
const owner: Caller = { tenantId: TENANT, actor: "owner", actorId: `owner-13-3-${run}` };
const sys: Caller = { tenantId: TENANT, actor: "system", actorId: `test-13-3-${run}` };
const inTenant = <T,>(work: Parameters<typeof withTenant<T>>[1]) => withTenant(sys, work, "service");
const OK = { kind: "success", text: JSON.stringify({ verdict: "ok", issues: [] }) } as const;
const gw = () => {
  const fake = createFakeAdapter(OK);
  return { fake, gateway: createModelGateway(fake) };
};
const TEMPLATE = (customer: string, treatment: string, slot: string) => `Halo ${customer}, booking ${treatment} pada ${slot} sudah dikonfirmasi. Mohon hadir 10 menit lebih awal. Terima kasih.`;
const task = (id: string) => inTenant((tx) => tx.getById<TaskRow>("tasks", id));
/** Facial Dasar: 60 minutes, 150000, per the seeded Denana Playbook. Times below are Asia/Makassar (UTC+8). */
const request = async (customerName: string, requestedAt: string, treatment = "Facial Dasar") => {
  const { fake, gateway } = gw();
  const r = await createBookingRequest(owner, { customerName, treatment, requestedAt, note: null }, "direct", async () => gateway);
  return { fake, execution: r.execution!, id: r.created.id };
};
async function addBooking(startsAt: string, endsAt: string, status: "confirmed" | "requested" | "rejected") {
  const t = await inTenant(async (tx) => (await tx.query<{ id: string }>("select id from treatments where name = 'Facial Dasar'"))[0]);
  await inTenant((tx) =>
    tx.insert("bookings", { customer_name: "Pelanggan Contoh", treatment_id: t.id, starts_at: startsAt, ends_at: endsAt, status, ...(status === "rejected" ? { reject_reason: "Contoh" } : {}) }),
  );
}
/** Every status the task ever moved to, from its audit trail. */
const statusesOf = async (id: string) =>
  (await inTenant((tx) => tx.query<{ payload: { to?: string } }>("select payload from audit_log where task_id = $1 and type = 'task.transition' order by seq", [id]))).map((e) => e.payload.to);
const anomalyOf = async (id: string) => (await task(id)).anomaly ?? "";
let ownerEmail = "";
let ownerPassword = "";
beforeAll(async () => {
  trackTenant(TENANT);
  ownerEmail = `booking-draft-${run}@denana.example`;
  ownerPassword = (
    await seedTenant({ key: "denana", tenantId: TENANT, playbookFile: "apps/denana-services/playbook.json", ownerEmail, pack: "services", slug: `draft-${run}` })
  ).credential!.password;
}, 120_000);
afterAll(async () => {
  await closeAllPools();
});
describe("registration (items ii, iv, vi)", () => {
  it("registers the gated action type, the services rules, the executor with prepare, and the specialist keywords", () => {
    expect(getActionType(BOOKING_ACTION_TYPE)).toMatchObject({ gated: true });
    expect(getCheckerPack("services")!.rules.map((r) => r.id)).toEqual(bookingRules.map((r) => r.id));
    expect(bookingRules.map((r) => r.id)).toEqual(
      expect.arrayContaining(["services.booking.customer", "services.booking.treatment", "services.booking.price", "services.booking.slot", "services.booking.not_past", "services.booking.overlap"]),
    );
    expect(getAgentExecutor("booking")?.prepare).toBeTypeOf("function");
    expect(getSpecialist("booking")).toMatchObject({ pack: "services", label: "Booking" });
    expect(getSpecialist("booking")!.keywords).toEqual([...BOOKING_KEYWORDS]);
  });
});
describe("slot format and pure rules", () => {
  const at = new Date("2026-12-15T02:00:00Z"); // 10:00 WITA, a Tuesday
  it("renders the fixed pattern in the business timezone and the tenant language", () => {
    expect(formatSlot(at, "Asia/Makassar", "id")).toBe("Selasa, 15 Des 2026, 10:00 WITA");
    expect(formatSlot(at, "Asia/Makassar", "en")).toBe("Tuesday, 15 Dec 2026, 10:00 WITA");
    expect(formatSlot(new Date("2027-03-05T16:30:00Z"), "Asia/Makassar", "id")).toBe("Sabtu, 6 Mar 2027, 00:30 WITA"); // crosses midnight in the business zone
    expect(formatSlot(at, "Asia/Jakarta", "en")).toBe("Tuesday, 15 Dec 2026, 09:00 WIB");
  });
  it("half-open intervals: back-to-back is not an overlap", () => {
    expect(intervalsOverlap(10, 20, 20, 30)).toBe(false);
    expect(intervalsOverlap(20, 30, 10, 20)).toBe(false);
    expect(intervalsOverlap(10, 20, 19, 30)).toBe(true);
    expect(intervalsOverlap(10, 40, 20, 30)).toBe(true);
  });
  it("refuses to fill a placeholder from anywhere but the records", () => {
    expect(() => renderConfirmation("Halo {customer} {room}", { customer: "A", treatment: "T", slot: "S" })).toThrow(/room/);
    expect(() => renderConfirmation("Halo {customer}", { customer: " ", treatment: "T", slot: "S" })).toThrow(/customer/);
  });
});
describe("draft from records", () => {
  it("a valid request: the draft equals its source records field for field, only the review used the model", async () => {
    const { fake, execution, id } = await request("Contoh Pelanggan Satu", "2031-03-10T10:00");
    expect(execution).toMatchObject({ status: "pending_approval", draftAttached: true });
    expect(fake.calls).toHaveLength(1);
    expect(JSON.stringify(fake.calls[0].system)).toMatch(/review a draft/);
    const t = await task(id);
    const rec = await inTenant(async (tx) => (await tx.query<{ id: string; name: string; duration_minutes: number; price: number }>("select * from treatments where name = 'Facial Dasar'"))[0]);
    const slot = "Monday, 10 Mar 2031, 10:00 WITA";
    expect(t.payload).toMatchObject({ kind: "booking_request", action_type: BOOKING_ACTION_TYPE });
    expect((t.payload as { fields: unknown }).fields).toEqual({
      customer: "Contoh Pelanggan Satu",
      treatment: rec.name,
      treatment_id: rec.id,
      price: rec.price,
      starts_at: "2031-03-10T02:00:00.000Z",
      ends_at: new Date(Date.parse("2031-03-10T02:00:00Z") + rec.duration_minutes * 60_000).toISOString(),
      slot,
      message: TEMPLATE("Contoh Pelanggan Satu", "Facial Dasar", slot),
    });
    expect(rec.price).toBe(150000);
    // C3: the check passed but nothing is confirmed on a model's say-so; no booking row exists for the task yet.
    expect(await inTenant((tx) => tx.query("select 1 from bookings where task_id = $1", [id]))).toHaveLength(0);
  });
  it("the slot follows the tenant's ui_language", async () => {
    await inTenant((tx) => tx.query("update settings set ui_language = 'id' where tenant_id = $1", [TENANT]));
    try {
      const { id, execution } = await request("Contoh Pelanggan Dua", "2031-03-11T10:00");
      expect(execution.status).toBe("pending_approval");
      const f = (await task(id)).payload.fields as { slot: string; message: string };
      expect(f.slot).toBe("Selasa, 11 Mar 2031, 10:00 WITA");
      expect(f.message).toBe(TEMPLATE("Contoh Pelanggan Dua", "Facial Dasar", "Selasa, 11 Mar 2031, 10:00 WITA"));
    } finally {
      await inTenant((tx) => tx.query("update settings set ui_language = 'en' where tenant_id = $1", [TENANT]));
    }
  });
  it("the end comes from the treatment's duration read live", async () => {
    const { id } = await request("Contoh Pelanggan Tiga", "2031-03-12T10:00", "Facial Jerawat"); // 75 minutes
    expect((await task(id)).payload.fields).toMatchObject({ starts_at: "2031-03-12T02:00:00.000Z", ends_at: "2031-03-12T03:15:00.000Z", price: 200000 });
  });
});
describe("overlap rule (Property 6)", () => {
  it("overlapping a confirmed booking is flagged and the task cannot reach Pending Approval", async () => {
    await addBooking("2031-04-01T02:30:00Z", "2031-04-01T03:30:00Z", "confirmed"); // 10:30-11:30 WITA
    const { execution, id } = await request("Contoh Tumpang", "2031-04-01T10:00"); // 10:00-11:00 WITA
    // The draft is rebuilt from the same records on every rework return, so the anomaly persists and the bounded
    // rework loop ends the task visibly Failed (core behavior, task 6.2). It never reaches Pending Approval.
    expect(execution.status).toBe("failed");
    expect(execution.error).toMatch(/overlaps confirmed booking/);
    expect(await anomalyOf(id)).toMatch(/overlaps confirmed booking/);
    expect(await statusesOf(id)).not.toContain("pending_approval");
    expect(await inTenant((tx) => tx.query("select 1 from bookings where task_id = $1", [id]))).toHaveLength(0);
  });
  it("back-to-back with confirmed bookings on both sides is not flagged", async () => {
    await addBooking("2031-04-02T01:00:00Z", "2031-04-02T02:00:00Z", "confirmed"); // 09:00-10:00 WITA
    await addBooking("2031-04-02T03:00:00Z", "2031-04-02T04:00:00Z", "confirmed"); // 11:00-12:00 WITA
    const { execution } = await request("Contoh Berurutan", "2031-04-02T10:00"); // 10:00-11:00 WITA
    expect(execution.status).toBe("pending_approval");
  });
  it("overlapping only 'requested' or 'rejected' rows is not flagged", async () => {
    await addBooking("2031-04-03T02:00:00Z", "2031-04-03T03:00:00Z", "requested");
    await addBooking("2031-04-03T02:00:00Z", "2031-04-03T03:00:00Z", "rejected");
    const { execution } = await request("Contoh Tidak Memblokir", "2031-04-03T10:00");
    expect(execution.status).toBe("pending_approval");
  });
});
describe("price and field-comparison rules", () => {
  const price = bookingRules.find((r) => r.id === "services.booking.price")!;
  const sources = { treatment: { price: 150000 } };
  it("blocks a draft whose carried price disagrees with the treatment record, passes the exact price", () => {
    const base = { actionType: BOOKING_ACTION_TYPE, sources };
    expect(price.check({ ...base, fields: { price: 150000 } } as never)).toEqual([]);
    expect(price.check({ ...base, fields: { price: 100000 } } as never)).toHaveLength(1);
    expect(price.check({ ...base, fields: { price: "150000" } } as never)).toHaveLength(1);
    expect(price.check({ ...base, fields: {} } as never)).toHaveLength(1);
  });
  it("blocks a draft whose customer or slot disagrees with its source", () => {
    const rule = (id: string) => bookingRules.find((r) => r.id === id)!;
    const src = { request: { customer_name: "A" }, slot: "S" };
    expect(rule("services.booking.customer").check({ actionType: BOOKING_ACTION_TYPE, fields: { customer: "B" }, sources: src } as never)).toHaveLength(1);
    expect(rule("services.booking.slot").check({ actionType: BOOKING_ACTION_TYPE, fields: { slot: "S" }, sources: src } as never)).toEqual([]);
    expect(rule("services.booking.slot").check({ actionType: BOOKING_ACTION_TYPE, fields: { slot: "Other" }, sources: src } as never)).toHaveLength(1);
  });
});
describe("past slot", () => {
  it("a slot in the past is flagged before Pending Approval; the intake itself still accepts it", async () => {
    expect(() => parseBookingRequest({ customerName: "X", treatment: "Facial Dasar", requestedAt: "2020-01-06T10:00" })).not.toThrow();
    const { execution, id } = await request("Contoh Masa Lalu", "2020-01-06T10:00");
    expect(execution.status).toBe("failed");
    expect(execution.error).toMatch(/in the past/);
    expect(await anomalyOf(id)).toMatch(/in the past/);
    expect(await statusesOf(id)).not.toContain("pending_approval");
  });
});
describe("Maestro routing to the Booking specialist", () => {
  const specialists = () => listSpecialistsForPack("services");
  it.each([
    "Please book an appointment for Ibu Sari tomorrow",
    "Any new bookings today?",
    "Tolong atur jadwal untuk Ibu Sari besok",
    "Ada reservasi baru?",
  ])("routes %j to booking", (body) => {
    expect(specialistForCommand({ threadAgent: "maestro", body, specialists: specialists() })).toBe("booking");
  });
  it.each(["How much did we earn this week?", "Ubah nama asisten", "Write a poem"])("leaves %j on the generic path", (body) => {
    expect(specialistForCommand({ threadAgent: "maestro", body, specialists: specialists() })).toBeNull();
  });
  it("end to end: a booking command in the Maestro thread becomes a Booking task that asks for a request and drafts nothing", async () => {
    const token = (await signInWithPassword(ownerEmail, ownerPassword))!.sessionToken;
    const chat = await loadChat(token);
    const maestro = chat.threads.find((t) => t.agent === "maestro")!;
    const { gateway, fake } = gw();
    const sent = await sendChatMessage(token, { threadId: maestro.id, body: "Tolong atur jadwal booking untuk Ibu Sari" }, async () => gateway);
    expect(sent.route).toBe("command");
    const t = await task(sent.task!.id);
    expect(t.agent).toBe("booking");
    expect(t.status).toBe("working");
    expect(t.payload).not.toHaveProperty("fields");
    expect(fake.calls).toHaveLength(0);
  });
  it("an unrelated command still goes to the Maestro", async () => {
    const token = (await signInWithPassword(ownerEmail, ownerPassword))!.sessionToken;
    const chat = await loadChat(token);
    const maestro = chat.threads.find((t) => t.agent === "maestro")!;
    const { gateway } = gw();
    const sent = await sendChatMessage(token, { threadId: maestro.id, body: "Write a poem" }, async () => gateway);
    expect((await task(sent.task!.id)).agent).toBe("maestro");
  });
});
