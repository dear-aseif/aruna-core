import { describe, expect, it } from "vitest";
import "@/server/packs";
import { questionIntentsForPack } from "@/server/questions/registry";
import { BOOKING_PERIODS, bookingsRangeHeader, periodToRange } from "../src/bookings-range";
// Task 17.1 (design amendment #31, T4-T5): bookings_range. Written BEFORE the implementation (17.3):
// expected to fail until then. Asia/Makassar is UTC+8 with no DST. The business date is the date of the
// question's instant in the Playbook timezone, never the UTC date. A week is Monday to Sunday.
const TZ = "Asia/Makassar";
// 2026-12-10 is a Thursday. Instant below is 04:00 local Thursday, still Wednesday 20:00 in UTC.
const THURSDAY = new Date("2026-12-09T20:00:00Z");
describe("periodToRange", () => {
  it("today is the business date, not the UTC date", () => {
    expect(periodToRange("today", THURSDAY, TZ)).toEqual({ from: "2026-12-10", to: "2026-12-10" });
  });
  it("tomorrow is the next business date", () => {
    expect(periodToRange("tomorrow", THURSDAY, TZ)).toEqual({ from: "2026-12-11", to: "2026-12-11" });
  });
  it("this_week runs Monday to Sunday around the business date", () => {
    expect(periodToRange("this_week", THURSDAY, TZ)).toEqual({ from: "2026-12-07", to: "2026-12-13" });
  });
  it("this_week on a Sunday still ends that Sunday", () => {
    expect(periodToRange("this_week", new Date("2026-12-13T10:00:00Z"), TZ)).toEqual({ from: "2026-12-07", to: "2026-12-13" });
  });
  it("this_week on the first minutes of a local Monday (still Sunday in UTC) starts that Monday", () => {
    expect(periodToRange("this_week", new Date("2026-12-13T16:30:00Z"), TZ)).toEqual({ from: "2026-12-14", to: "2026-12-20" });
  });
  it("this_month covers the first to the last day of the business month", () => {
    expect(periodToRange("this_month", THURSDAY, TZ)).toEqual({ from: "2026-12-01", to: "2026-12-31" });
  });
  it("this_month handles a leap February", () => {
    expect(periodToRange("this_month", new Date("2028-02-10T04:00:00Z"), TZ)).toEqual({ from: "2028-02-01", to: "2028-02-29" });
  });
  it("tomorrow crosses a year boundary", () => {
    expect(periodToRange("tomorrow", new Date("2026-12-31T04:00:00Z"), TZ)).toEqual({ from: "2027-01-01", to: "2027-01-01" });
  });
  it("this_month uses the business month when UTC is still the previous month", () => {
    // 2026-12-31T17:00Z is 2027-01-01 01:00 in Makassar.
    expect(periodToRange("this_month", new Date("2026-12-31T17:00:00Z"), TZ)).toEqual({ from: "2027-01-01", to: "2027-01-31" });
  });
  it("is defined for exactly the four periods", () => {
    expect([...BOOKING_PERIODS]).toEqual(["today", "tomorrow", "this_week", "this_month"]);
  });
});
describe("bookingsRangeHeader", () => {
  it("shows the range used, in both languages", () => {
    const range = { from: "2026-12-07", to: "2026-12-13" };
    for (const language of ["en", "id"] as const) {
      const header = bookingsRangeHeader("this_week", range, language);
      expect(header).toContain("2026-12-07");
      expect(header).toContain("2026-12-13");
    }
  });
  it("shows a single date once for a one-day period", () => {
    const header = bookingsRangeHeader("tomorrow", { from: "2026-12-11", to: "2026-12-11" }, "en");
    expect(header.match(/2026-12-11/g)).toHaveLength(1);
  });
});
describe("bookings_range registration", () => {
  it("the Services pack registers bookings_range next to bookings_today", () => {
    const ids = questionIntentsForPack("services").map((i) => i.id);
    expect(ids).toContain("bookings_range");
    expect(ids).toContain("bookings_today");
  });
});
