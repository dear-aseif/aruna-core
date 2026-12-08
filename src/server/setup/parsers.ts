import type { SetupParse } from "../packs/registry";
/**
 * Tolerant, deterministic field parsers of the setup flow (task 18.3, founder rule "not too rigid").
 * Each accepts the ways an Indonesian owner normally types (case and surrounding whitespace never matter)
 * and refuses everything outside that clear set. Nothing here guesses: an unclear answer is an `invalid`
 * result and the question is asked again. Pure: no I/O, no clock, no model.
 */
export const MAX_NUMBER = 1_000_000_000;
const bad = (reasonKey: string): SetupParse => ({ ok: false, reasonKey });
const good = (value: unknown): SetupParse => ({ ok: true, value });
export const squash = (s: string) => s.trim().replace(/\s+/g, " ");
/** Lower-cased, trimmed, inner whitespace collapsed: the form every vocabulary check compares. */
export const normalize = (s: string) => squash(s).toLowerCase();
const hasControl = (s: string) => /\p{Cc}/u.test(s);
export function parseText(text: string, max: number, reasonKey: string): SetupParse {
  const t = squash(text);
  if (!t || [...t].length > max || hasControl(t)) return bad(reasonKey);
  return good(t);
}
export function parseTimezone(text: string): SetupParse {
  const t = text.trim();
  if (!t || t.length > 64) return bad("setup.invalid.timezone");
  try {
    return good(new Intl.DateTimeFormat("en", { timeZone: t }).resolvedOptions().timeZone);
  } catch {
    return bad("setup.invalid.timezone");
  }
}
/** A whole number of at least `min`. */
export function parseCount(text: string, min: number, max: number, reasonKey: string): SetupParse {
  const t = text.trim();
  if (!/^\d{1,10}$/.test(t)) return bad(reasonKey);
  const n = Number(t);
  return n >= min && n <= max ? good(n) : bad(reasonKey);
}
/** Whole rupiah: "150000", "150.000", "Rp150.000", "Rp 150.000", "150rb", "150 ribu", optionally ending ",-". */
export function parseMoney(text: string): SetupParse {
  let t = normalize(text).replace(/^rp\.?\s*/, "").replace(/,-$/, "");
  let factor = 1;
  const thousands = /^(\d+)\s*(?:rb|ribu)$/.exec(t);
  if (thousands) {
    t = thousands[1];
    factor = 1000;
  }
  if (!/^\d+$/.test(t) && !/^\d{1,3}(\.\d{3})+$/.test(t)) return bad("setup.invalid.price");
  const n = Number(t.replace(/\./g, "")) * factor;
  return n <= MAX_NUMBER ? good(n) : bad("setup.invalid.price");
}
/** Minutes: "90" (minutes), "30 menit", "1 jam". Between 1 minute and 24 hours. */
export function parseMinutes(text: string): SetupParse {
  const m = /^(\d{1,4})\s*(?:(menit|mnt|min|minutes?)|(jam|hours?|hrs?))?$/.exec(normalize(text));
  if (!m) return bad("setup.invalid.duration");
  const n = Number(m[1]) * (m[3] ? 60 : 1);
  return n >= 1 && n <= 24 * 60 ? good(n) : bad("setup.invalid.duration");
}
const DAY_CODE = ["mon", "tue", "wed", "thu", "fri", "sat", "sun"] as const;
/** Day names the owner may type, Indonesian and English, full and short. Index is Monday = 0. */
const DAY_WORDS: Record<string, number> = {
  senin: 0, sen: 0, monday: 0, mon: 0,
  selasa: 1, sel: 1, tuesday: 1, tue: 1, tues: 1,
  rabu: 2, rab: 2, wednesday: 2, wed: 2,
  kamis: 3, kam: 3, thursday: 3, thu: 3, thur: 3, thurs: 3,
  jumat: 4, "jum'at": 4, jum: 4, friday: 4, fri: 4,
  sabtu: 5, sab: 5, saturday: 5, sat: 5,
  minggu: 6, ahad: 6, min: 6, sunday: 6, sun: 6,
};
const DAY = Object.keys(DAY_WORDS).sort((a, b) => b.length - a.length).join("|");
const RANGE = "(?:-|\u2013|\u2014|s\\/d|s\\.d\\.?|sd|sampai(?:\\s+dengan)?|hingga|to|until|through|thru)";
const TIME = "(\\d{1,2})(?:[:.](\\d{2}))?";
const HOURS = new RegExp(`^(${DAY})(?:\\s*${RANGE}\\s*(${DAY}))?\\s*(?:jam|pukul|from|at)?\\s*${TIME}\\s*${RANGE}\\s*${TIME}$`);
const pad = (n: number) => String(n).padStart(2, "0");
/**
 * Opening hours: days, then the time range. Days: one day or "senin-sabtu", "senin s/d sabtu", "monday to
 * saturday" (ID and EN names). Times: "09:00-17:00", "09.00-17.00", "9-5". An end hour lower than the start
 * hour means PM ("9-5" is 09:00-17:00) when the start hour is 12 or less. Days are required: hours alone,
 * a single time, a reversed day range or a close at or before the open are refused.
 */
export function parseHours(text: string): SetupParse {
  const m = HOURS.exec(normalize(text).replace(/\u2019/g, "'"));
  if (!m) return bad("setup.invalid.hours");
  const from = DAY_WORDS[m[1]];
  const to = m[2] === undefined ? from : DAY_WORDS[m[2]];
  if (to < from) return bad("setup.invalid.hours");
  const sh = Number(m[3]);
  const sm = m[4] === undefined ? 0 : Number(m[4]);
  let eh = Number(m[5]);
  const em = m[6] === undefined ? 0 : Number(m[6]);
  if (sh > 23 || eh > 23 || sm > 59 || em > 59) return bad("setup.invalid.hours");
  if (eh < sh && sh <= 12 && eh >= 1 && eh <= 11) eh += 12;
  const open = sh * 60 + sm;
  const close = eh * 60 + em;
  if (close <= open) return bad("setup.invalid.hours");
  return good(DAY_CODE.slice(from, to + 1).map((day) => ({ day, open: `${pad(sh)}:${pad(sm)}`, close: `${pad(eh)}:${pad(em)}` })));
}
/** Owner input vocabulary (what the owner types), not display text. */
const FINISH_WORDS: readonly string[] = ["selesai", "cukup", "sudah", "done"];
const APPROVAL_WORDS: readonly string[] = ["ya", "aktifkan", "ya, aktifkan", "ya aktifkan", "yes"];
/** The word that ends the catalog: "selesai", "cukup", "sudah", "done". */
export const isFinishWord = (text: string): boolean => FINISH_WORDS.includes(normalize(text));
/** The explicit approval of the summary: "ya", "aktifkan", "ya, aktifkan", "yes". Anything else ("ok deh", "mungkin") is not one. */
export const isApproval = (text: string): boolean => APPROVAL_WORDS.includes(normalize(text).replace(/\s*,\s*/g, ", "));
