import { describe, expect, it } from "vitest";
import "@/server/packs";
import { runBattery, THRESHOLD, translateWithFake, type Row } from "../../../tests/support/translation-battery";
// Task 17.1 (design amendment #31, T3-T5, T9): the Services translation table. Written BEFORE the translator
// (17.2) and bookings_range (17.3): expected to fail until then. Synthetic questions only. bookings_range takes
// a closed enum {period}; bookings_today takes the existing {text} match; out-of-scope gives {intent: null}.
const range = (text: string, period: "today" | "tomorrow" | "this_week" | "this_month"): Row => [text, { intent: "services.bookings_range", params: { period } }];
const today = (text: string): Row => [text, { intent: "services.bookings_today", params: { text } }];
const none = (text: string): Row => [text, { intent: null }];
export const SERVICES_TABLE: Row[] = [
  // this_week
  range("siapa aja yang booking pekan ini?", "this_week"),
  range("booking minggu ini apa saja", "this_week"),
  range("jadwal treatment pekan ini gimana", "this_week"),
  range("ada tamu apa aja minggu ini?", "this_week"),
  range("who is booked this week?", "this_week"),
  range("show me the bookings for this week", "this_week"),
  range("what's on the schedule this week", "this_week"),
  // tomorrow
  range("booking besok apa saja", "tomorrow"),
  range("besok ada yang booking nggak?", "tomorrow"),
  range("jadwal besok siapa saja yang datang", "tomorrow"),
  range("what bookings do we have tomorrow?", "tomorrow"),
  range("is anyone booked for tomorrow", "tomorrow"),
  range("tamu besok siapa aja ya", "tomorrow"),
  // this_month
  range("bulan ini ada booking apa", "this_month"),
  range("booking bulan ini siapa saja", "this_month"),
  range("jadwal treatment sebulan ini", "this_month"),
  range("show all bookings this month", "this_month"),
  range("how many people booked this month?", "this_month"),
  // today (explicit range intent through a paraphrase the keyword recognizer misses)
  range("hari ini ada tamu siapa aja?", "today"),
  range("who is coming in today", "today"),
  range("treatment apa yang dijadwalkan sekarang hari ini", "today"),
  // bookings_today fast path text match
  today("booking hari ini apa saja"),
  today("ada booking apa hari ini?"),
  today("what bookings do we have today?"),
  // out of scope: wrong data must never be returned, so these map to null
  none("booking bulan depan ada apa saja?"),
  none("kemarin siapa yang booking?"),
  none("berapa harga facial acne?"),
  none("stok serum tinggal berapa"),
  none("tolong kirim pengingat ke Sari"),
  none("kapan matahari terbit di Bima?"),
];
describe("Services translation table", () => {
  it("has about 30 questions, including the three founder examples", () => {
    expect(SERVICES_TABLE.length).toBeGreaterThanOrEqual(28);
    const texts = SERVICES_TABLE.map(([text]) => text);
    for (const must of ["siapa aja yang booking pekan ini?", "booking besok apa saja", "bulan ini ada booking apa"]) expect(texts).toContain(must);
  });
  it("uses all four periods", () => {
    const periods = new Set(SERVICES_TABLE.flatMap(([, e]) => (e.intent === "services.bookings_range" ? [String(e.params.period)] : [])));
    expect([...periods].sort()).toEqual(["this_month", "this_week", "today", "tomorrow"]);
  });
  it.each(SERVICES_TABLE)("translates %j", async (question, expected) => {
    expect(await translateWithFake("services", question, JSON.stringify(expected))).toEqual(expected);
  });
  it(`passes the acceptance battery at ${THRESHOLD * 100}% or better (intent and params both correct)`, async () => {
    const { rate, wrong } = await runBattery("services", SERVICES_TABLE);
    expect(wrong).toEqual([]);
    expect(rate).toBeGreaterThanOrEqual(THRESHOLD);
  });
});
