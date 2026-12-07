import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "@/server/packs"; // the composition point registers each pack's question intents (task 16.4)
import { withTenant } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import type { GatewayFactory } from "@/server/chat";
import { createModelGateway } from "@/server/gateway";
import { questionIntentsForPack } from "@/server/questions/registry";
import { createFakeAdapter } from "../../../tests/support/fake-adapter";
import { ask, commandCountOf, seedQuestionStudio, taskCountOf, type QuestionTenant } from "../../../tests/support/question-fixtures";
import { createBookingRequest } from "../src/booking-request";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 16.2 (design §2.6 amendment #9, R1-R4, R7): the Services intent bookings_today. Written BEFORE the
// implementation (16.3 core, 16.4 intent): expected to fail until then. Real database, synthetic tenants.
//
// Assumptions the implementation must meet (flagged in the 16.2 report):
//   - "Today" is the tenant's business date in the Playbook timezone (Asia/Makassar, UTC+8, no DST), taken
//     from the instant of the question, never the UTC date.
//   - Confirmed = `bookings` rows with status confirmed starting that business date. Pending = OPEN booking-request
//     tasks (the 13.5 definition) whose requested time falls on that business date ("by the business date", R2).
//   - The answer names each booking by customer and local start time; decided (rejected) rows are not listed.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });

const servicesIntents = () => questionIntentsForPack("services");
const recognizedBy = (text: string) => servicesIntents().filter((i) => i.recognize(text) !== null).map((i) => i.id);

describe("bookings_today is registered for the Services pack only", () => {
  it("the Services pack registers bookings_today and bookings_range", () => {
    expect(servicesIntents().map((i) => i.id)).toEqual(["bookings_today", "bookings_range"]);
    expect(servicesIntents().every((i) => i.pack === "services")).toBe(true);
  });
});

describe("bookings_today recognizer (Indonesian and English, deterministic, no model)", () => {
  it.each([
    ["id", "booking hari ini apa saja"],
    ["id", "ada booking apa hari ini?"],
    ["id", "jadwal booking hari ini"],
    ["id", "siapa saja yang booking hari ini?"],
    ["en", "what bookings do we have today?"],
    ["en", "show today's bookings"],
    ["en", "who is booked today?"],
    ["en", "Bookings today"],
  ])("%s: %s", (_lang, text) => {
    expect(recognizedBy(text)).toEqual(["bookings_today"]);
  });
  it.each([
    "Confirm the booking for Sari tomorrow at 10:00",
    "Buat booking untuk Sari besok jam 10",
    "Buat tugas konfirmasi booking untuk Sari besok jam 10",
    "What is the Booking agent doing?",
    "Apa yang sedang dikerjakan agen Booking?",
    "Apa yang menunggu persetujuan saya?",
    "cek stock baju seragam putih LP hari ini tinggal berapa bro?",
    "Kapan matahari terbit di Bima?",
  ])("is not recognized: %s", (text) => {
    expect(recognizedBy(text)).toEqual([]);
  });
});

// ---- answers by the tenant's business date, through the real chat service ----
const run = randomBytes(4).toString("hex");
const STUDIO_A = randomUUID();
const STUDIO_B = randomUUID();
let studioA: QuestionTenant;
let studioB: QuestionTenant;
const fake = createFakeAdapter({ kind: "success", text: JSON.stringify({ action_type: "chat.test.draft", fields: { item: "x" } }) });
let factoryCalls = 0;
const gatewayFor: GatewayFactory = async () => {
  factoryCalls++;
  return createModelGateway(fake);
};
const okGateway = async () => createModelGateway(createFakeAdapter({ kind: "success", text: JSON.stringify({ verdict: "ok", issues: [] }) }));

// Asia/Makassar is UTC+8 with no DST. The date is fixed once, here, from the real clock at module load.
const MAKASSAR_OFFSET_MIN = 8 * 60;
const localDate = (days: number) => new Date(Date.now() + MAKASSAR_OFFSET_MIN * 60_000 + days * 86_400_000).toISOString().slice(0, 10);
const localInstant = (date: string, hh: number, mm: number) => new Date(Date.parse(`${date}T00:00:00Z`) + ((hh * 60 + mm) - MAKASSAR_OFFSET_MIN) * 60_000).toISOString();
const TODAY = localDate(0);
const TOMORROW = localDate(1);
const YESTERDAY = localDate(-1);
const NEXT_WEEK = localDate(7);

async function addConfirmed(t: QuestionTenant, customer: string, date: string, from: [number, number], to: [number, number], status: "confirmed" | "rejected" = "confirmed") {
  await withTenant(t.caller, async (tx) => {
    const treatment = (await tx.query<{ id: string }>("select id from treatments order by name limit 1"))[0];
    await tx.insert("bookings", {
      customer_name: customer,
      treatment_id: treatment.id,
      starts_at: localInstant(date, from[0], from[1]),
      ends_at: localInstant(date, to[0], to[1]),
      status,
      ...(status === "rejected" ? { reject_reason: "Contoh" } : {}),
    });
  });
}

beforeAll(async () => {
  studioA = await seedQuestionStudio({ tenantId: STUDIO_A, run, label: "sa" });
  studioB = await seedQuestionStudio({ tenantId: STUDIO_B, run, label: "sb" });
  // Studio A. Local 00:30 today is the previous day in UTC; local 00:30 tomorrow is still today in UTC.
  await addConfirmed(studioA, "Contoh Pagi", TODAY, [0, 30], [1, 30]);
  await addConfirmed(studioA, "Contoh Siang", TODAY, [10, 0], [11, 0]);
  await addConfirmed(studioA, "Contoh Besok", TOMORROW, [0, 30], [1, 30]);
  await addConfirmed(studioA, "Contoh Kemarin", YESTERDAY, [23, 0], [23, 59]);
  await addConfirmed(studioA, "Contoh Ditolak", TODAY, [14, 0], [15, 0], "rejected");
  // Open requests (Pending Approval): one for today, one for next week.
  for (const [name, date] of [["Contoh Menunggu Hari Ini", TODAY], ["Contoh Menunggu Minggu Depan", NEXT_WEEK]] as const) {
    await createBookingRequest(studioA.caller, { customerName: name, treatment: "Facial Dasar", requestedAt: `${date}T16:30`, note: null }, "direct", okGateway);
  }
  // Studio B: its own booking today. It must never appear in A's answer, and A's must never appear in B's.
  await addConfirmed(studioB, "Contoh Tenant B", TODAY, [9, 0], [10, 0]);
}, 240_000);
afterAll(async () => {
  await closeAllPools();
});

const line = (text: string, name: string) => text.split("\n").find((l) => l.includes(name));

describe("bookings_today answers", () => {
  it.each([
    ["Maestro thread, Indonesian", "maestro", "booking hari ini apa saja"],
    ["Booking specialist thread, English", "booking", "what bookings do we have today?"],
  ])("%s: today's confirmed bookings and pending requests, same thread, zero tasks, no model call", async (_n, agent, text) => {
    const tasks = await taskCountOf(studioA.caller);
    const commands = await commandCountOf(studioA.caller);
    const modelCalls = fake.calls.length;
    const factory = factoryCalls;
    const { result, asked, reply, messages } = await ask(studioA, agent, text, gatewayFor);
    expect(result).toMatchObject({ route: "question", task: null });
    // confirmed, by local start time (00:30 and 10:00), in start order
    expect(line(reply.body, "Contoh Pagi")).toMatch(/00[:.]30/);
    expect(line(reply.body, "Contoh Siang")).toMatch(/10[:.]00/);
    expect(reply.body.indexOf("Contoh Pagi")).toBeLessThan(reply.body.indexOf("Contoh Siang"));
    // pending request for today is listed; the one for another day and every other row is not
    expect(reply.body).toContain("Contoh Menunggu Hari Ini");
    expect(reply.body).not.toContain("Contoh Menunggu Minggu Depan");
    expect(reply.body).not.toContain("Contoh Besok"); // tomorrow local (still "today" in UTC)
    expect(reply.body).not.toContain("Contoh Kemarin");
    expect(reply.body).not.toContain("Contoh Ditolak"); // decided: neither confirmed nor pending
    expect(messages.slice(-2).map((m) => m.sender)).toEqual(["owner", "agent"]);
    expect(asked.body).toBe(text);
    expect(asked.taskId).toBeNull();
    // a specialist thread names its own agent (listMessagesTx); the Maestro thread names the assistant
    expect(reply.senderName).toBe(agent === "maestro" ? "Aruna" : "Booking");
    expect(await taskCountOf(studioA.caller)).toBe(tasks);
    expect(await commandCountOf(studioA.caller)).toBe(commands);
    expect(fake.calls.length).toBe(modelCalls);
    expect(factoryCalls).toBe(factory);
  });
});

describe("tenant isolation of bookings answers", () => {
  it("each studio is answered from its own bookings only", async () => {
    const a = (await ask(studioA, "maestro", "booking hari ini apa saja", gatewayFor)).reply.body;
    const b = (await ask(studioB, "maestro", "booking hari ini apa saja", gatewayFor)).reply.body;
    expect(b).toContain("Contoh Tenant B");
    expect(b).not.toContain("Contoh Pagi");
    expect(b).not.toContain("Contoh Menunggu");
    expect(a).not.toContain("Contoh Tenant B");
  });
});
