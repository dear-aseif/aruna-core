import { describe, expect, it } from "vitest";
import { isApproval, isFinishWord, parseHours, parseMinutes, parseMoney } from "@/server/setup/parsers";
// Task 18.3 (founder rule "not too rigid"): every field parser tolerates the ways an Indonesian owner normally types,
// and refuses everything outside that clear set without guessing. Pure, synthetic input only.
type Day = { day: string; open: string; close: string };
const hours = (text: string): Day[] | null => {
  const r = parseHours(text);
  return r.ok ? (r.value as Day[]) : null;
};
const days = (h: Day[] | null) => h?.map((d) => d.day);
const span = (h: Day[] | null) => (h ? `${h[0].open}-${h[0].close}` : null);
const SIX = ["mon", "tue", "wed", "thu", "fri", "sat"];
describe("hours", () => {
  it.each([
    ["senin-sabtu 09:00-17:00", SIX, "09:00-17:00"],
    ["senin-sabtu 09.00-17.00", SIX, "09:00-17:00"],
    ["senin s/d sabtu 9-5", SIX, "09:00-17:00"],
    ["senin-sabtu 9-5", SIX, "09:00-17:00"],
    ["Senin S/D Sabtu 9-5", SIX, "09:00-17:00"],
    ["  senin sampai sabtu   09:00 - 17:00  ", SIX, "09:00-17:00"],
    ["senin - sabtu 9.00-17.00", SIX, "09:00-17:00"],
    ["monday to saturday 9-5", SIX, "09:00-17:00"],
    ["mon-sat 08:30-16:30", SIX, "08:30-16:30"],
    ["Monday-Friday 8-4", ["mon", "tue", "wed", "thu", "fri"], "08:00-16:00"],
    ["senin-jumat jam 8-4", ["mon", "tue", "wed", "thu", "fri"], "08:00-16:00"],
    ["sabtu 10-2", ["sat"], "10:00-14:00"],
    ["minggu 09:00-12:00", ["sun"], "09:00-12:00"],
    ["selasa-kamis 10:00-14:00", ["tue", "wed", "thu"], "10:00-14:00"],
    ["senin-sabtu 8-16", SIX, "08:00-16:00"],
    ["senin 12-5", ["mon"], "12:00-17:00"],
    ["senin-sabtu 9.30-5.30", SIX, "09:30-17:30"],
  ])("%s", (text, expectedDays, expectedSpan) => {
    const h = hours(text);
    expect(days(h)).toEqual(expectedDays);
    expect(span(h)).toBe(expectedSpan);
    expect(h!.every((d) => d.open === h![0].open && d.close === h![0].close)).toBe(true);
  });
  it("an end hour lower than the start hour means PM: 9-5 is 09:00-17:00", () => {
    expect(span(hours("senin-sabtu 9-5"))).toBe("09:00-17:00");
    expect(span(hours("senin-sabtu 10-3"))).toBe("10:00-15:00");
  });
  it.each([
    ["no days, times only", "9-5"],
    ["days only", "senin-sabtu"],
    ["a single time", "senin-sabtu 9"],
    ["an open range", "senin-sabtu 9-"],
    ["words for time", "senin-sabtu pagi sampai sore"],
    ["every day, in words", "setiap hari 9-5"],
    ["an unknown day", "senin-sabtuu 9-5"],
    ["reversed days", "sabtu-senin 9-5"],
    ["a day list", "senin, rabu, jumat 9-5"],
    ["two day ranges", "senin-rabu-jumat 9-5"],
    ["close before open in 24-hour form", "senin-sabtu 17:00-09:00"],
    ["close equal to open", "senin-sabtu 09:00-09:00"],
    ["start after noon, lower end", "senin-sabtu 13-5"],
    ["hour out of range", "senin-sabtu 25-5"],
    ["minutes out of range", "senin-sabtu 09:75-17:00"],
    ["end of 0", "senin-sabtu 9-0"],
    ["empty", ""],
    ["blank", "   "],
    ["something else", "nanti saja"],
  ])("refuses %s: %s", (_label, text) => {
    expect(hours(text)).toBeNull();
    const r = parseHours(text);
    expect(r).toEqual({ ok: false, reasonKey: "setup.invalid.hours" });
  });
});
describe("price", () => {
  it.each([
    ["150rb", 150000],
    ["150 rb", 150000],
    ["150RB", 150000],
    ["Rp150.000", 150000],
    ["Rp 150.000", 150000],
    ["rp. 150.000", 150000],
    ["  Rp150.000  ", 150000],
    ["150000", 150000],
    ["150.000", 150000],
    ["Rp150rb", 150000],
    ["150 ribu", 150000],
    ["Rp150.000,-", 150000],
    ["0", 0],
  ])("%s", (text, n) => {
    expect(parseMoney(text)).toEqual({ ok: true, value: n });
  });
  it.each(["seratus", "seratus ribu", "murah", "-5000", "150,000", "1.5rb", "150rbb", "Rp", "", "   ", "150.00", "1e5", "99999999999", "150 rupiah lebih"])("refuses '%s'", (text) => {
    expect(parseMoney(text)).toEqual({ ok: false, reasonKey: "setup.invalid.price" });
  });
});
describe("duration", () => {
  it.each([
    ["30 menit", 30],
    ["30menit", 30],
    ["30 Menit", 30],
    ["1 jam", 60],
    ["2 jam", 120],
    ["90", 90],
    ["  45  ", 45],
    ["45 min", 45],
    ["1 hour", 60],
  ])("%s", (text, n) => {
    expect(parseMinutes(text)).toEqual({ ok: true, value: n });
  });
  it.each(["0", "0 menit", "satu jam", "sekitar 30 menit", "1,5 jam", "1 jam 30 menit", "-30", "25 jam", "banyak", ""])("refuses '%s'", (text) => {
    expect(parseMinutes(text)).toEqual({ ok: false, reasonKey: "setup.invalid.duration" });
  });
});
describe("catalog closing word", () => {
  it.each(["selesai", "cukup", "sudah", "done", "Selesai", "  DONE ", "Cukup  "])("'%s' closes the catalog", (text) => {
    expect(isFinishWord(text)).toBe(true);
  });
  it.each(["belum", "selesai dong", "ok", "udah", "", "facial dasar"])("'%s' does not", (text) => {
    expect(isFinishWord(text)).toBe(false);
  });
});
describe("approval", () => {
  it.each(["ya", "aktifkan", "ya, aktifkan", "yes", "Ya", "YA, AKTIFKAN", "  yes  ", "ya ,aktifkan", "ya aktifkan"])("'%s' approves", (text) => {
    expect(isApproval(text)).toBe(true);
  });
  it.each(["ok deh", "ok", "mungkin", "tidak", "no", "nanti", "ya dong", "ya aktifkan dong", "yes please", "boleh", "", "   "])("'%s' does not", (text) => {
    expect(isApproval(text)).toBe(false);
  });
});
