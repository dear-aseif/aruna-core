import type { TenantTx } from "@/server/dal";
import { registerActionType, getActionType } from "@/server/checker/registry";
import { getCheckerPack, numberEquality, readPath, registerCheckerPack, requiredFields, type Anomaly, type CheckRule } from "@/server/checker";
import { getActivePlaybook } from "@/server/playbook";
import { getAgentExecutor, registerAgentExecutor, type PrepareContext, type PreparedDraft } from "@/server/runtime/executors";
import { getUiLanguage } from "@/server/settings";
import type { TaskRow } from "@/server/tasks";
import { translate, type Language } from "@/i18n/strings";
import { BOOKING_AGENT } from "./booking-agent";
/**
 * The Booking agent's confirmation draft and the deterministic overlap rule (task 13.3,
 * requirements 7.2 and 7.3, design §2.4 and §2.8, Property 6).
 *
 *   booking-request task -> Booking executor -> draft from the Playbook template, every critical fact
 *   (customer, treatment, start, end, slot) taken from the request and the treatment record ->
 *   Checker (rules below) -> Pending Approval only if every rule passes.
 *
 * No model writes any fact: the executor prepares the draft in code (`prepare`), the model review
 * only comments on the finished wording. A failed rule writes its anomaly to the task and returns it
 * to Working (Checker framework, task 6.2).
 *
 * THE OVERLAP RULE. Denana serves one client at a time. Intervals are half-open [starts_at, ends_at):
 * a booking that ends exactly when the next starts does not overlap it. Only CONFIRMED bookings
 * count; 'requested' and 'rejected' rows never block a slot. The rule is a pure function of the draft
 * and the loaded bookings; the database exclusion constraint (migration 0013) is the second line of
 * defence at approval time (13.4).
 *
 * PAYMENT (gate ruling 7.1, founder decision G, explicit statement): the confirmation carries the
 * treatment price from the record, and the rule `services.booking.price` requires it to equal the
 * treatment record's price exactly. NO Services action in this slice executes or records a payment,
 * or moves any payment state: nothing here is registered with a `payment` spec, and the bookings
 * table has no payment column. The price is a verified fact on the draft, nothing more.
 *
 * Approval outcome wiring (the action handler that records the booking) is task 13.4. Only the action
 * TYPE is declared here, as gated, so the Checker routes a passing draft to Pending Approval.
 */
export const BOOKING_ACTION_TYPE = "services.booking.confirm";
export const SERVICES_CHECKER_PACK = "services";
export const BOOKING_EXECUTOR_SYSTEM =
  "You are the Booking specialist of a facial treatment studio assistant. Confirmation drafts are prepared in code from the booking request and the treatment record; you never state a name, treatment, date or time yourself.";
/** A booking as the overlap rule sees it. */
export interface BookingSlot {
  id: string;
  status: string;
  starts_at: string;
  ends_at: string;
}
const MINUTE_MS = 60_000;
const instant = (v: unknown): number => (typeof v === "string" || v instanceof Date ? new Date(v).getTime() : Number.NaN);
/**
 * Half-open overlap of [aStart, aEnd) and [bStart, bEnd), in epoch milliseconds. Touching intervals
 * (one ends exactly when the other starts) do not overlap. Empty or inverted intervals never overlap.
 */
export function intervalsOverlap(aStart: number, aEnd: number, bStart: number, bEnd: number): boolean {
  if (!(aStart < aEnd) || !(bStart < bEnd)) return false;
  return aStart < bEnd && bStart < aEnd;
}
const WEEKDAYS: Record<Language, readonly string[]> = {
  en: ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"],
  id: ["Minggu", "Senin", "Selasa", "Rabu", "Kamis", "Jumat", "Sabtu"],
};
const MONTHS: Record<Language, readonly string[]> = {
  en: ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"],
  id: ["Jan", "Feb", "Mar", "Apr", "Mei", "Jun", "Jul", "Agu", "Sep", "Okt", "Nov", "Des"],
};
const SHORT_WEEKDAY = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
/** Indonesian zone abbreviations; any other zone falls back to its GMT offset. */
const ZONE_LABEL: Record<string, string> = { "Asia/Jakarta": "WIB", "Asia/Makassar": "WITA", "Asia/Jayapura": "WIT" };
/**
 * The deterministic slot text (founder decision I): the START of the booking in the business
 * timezone, in the tenant's ui_language, with a fixed pattern
 *   `<Weekday>, <day> <Mon> <year>, HH:mm <zone>`
 *   id: "Selasa, 15 Des 2026, 10:00 WITA"      en: "Tuesday, 15 Dec 2026, 10:00 WITA"
 * Day has no leading zero, time is 24-hour, names come from fixed tables (not from ICU locale data).
 * The zone label is WIB / WITA / WIT for the three Indonesian zones, otherwise `GMT+h[:mm]`.
 */
export function formatSlot(start: Date, timeZone: string, lang: Language): string {
  const f = new Intl.DateTimeFormat("en-US", { weekday: "short", year: "numeric", month: "2-digit", day: "2-digit", hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone, timeZoneName: "short" }).formatToParts(start);
  const p = Object.fromEntries(f.map((x) => [x.type, x.value]));
  const weekday = WEEKDAYS[lang][SHORT_WEEKDAY.indexOf(p.weekday)];
  const month = MONTHS[lang][Number(p.month) - 1];
  const zone = ZONE_LABEL[timeZone] ?? p.timeZoneName;
  return `${weekday}, ${Number(p.day)} ${month} ${p.year}, ${p.hour}:${p.minute} ${zone}`;
}
/** Fill the Playbook template. Every `{placeholder}` needs a value; an unknown or empty one throws, so no draft carries a hole or a guess. */
export function renderConfirmation(template: unknown, values: { customer: string; treatment: string; slot: string }): string {
  if (typeof template !== "string" || !template.trim()) throw new Error("the Playbook has no booking confirmation template");
  const map: Record<string, string> = { customer: values.customer, treatment: values.treatment, slot: values.slot };
  return template.replace(/\{(\w+)\}/g, (_m, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(map, key) || map[key].trim() === "") throw new Error(`template placeholder {${key}} cannot be filled from records`);
    return map[key];
  });
}
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);
/**
 * Build the confirmation draft for one booking-request task. Runs in the attempt's transaction
 * (tenant-bound). Every value comes from the task's request record and the treatment row.
 */
export async function prepareBookingDraft(ctx: PrepareContext): Promise<PreparedDraft> {
  const { tx, task } = ctx;
  const p = task.payload;
  const lang = await getUiLanguage(tx);
  // An owner's chat command routed to the Booking specialist is not a request record: nothing is drafted, and nothing is invented.
  if (readPath(p, "kind") !== "booking_request") return { kind: "needs_input", message: translate(lang, "booking.needs.request") };
  const customer = readPath(p, "customer_name");
  const treatmentId = readPath(p, "treatment_id");
  const requestedAt = instant(readPath(p, "requested_at"));
  if (typeof customer !== "string" || !customer.trim() || typeof treatmentId !== "string" || Number.isNaN(requestedAt)) throw new Error("the booking request is incomplete");
  // Duration and price are read live from the treatment record (founder decision B: the snapshot is taken at booking creation, 13.4).
  const treatment = await tx.maybeOne<{ id: string; name: string; duration_minutes: number; price: number }>("select id, name, duration_minutes, price from treatments where id = $1", [treatmentId]);
  if (!treatment) throw new Error("the requested treatment is not on record");
  const playbook = await getActivePlaybook(tx);
  const start = new Date(requestedAt);
  const end = new Date(requestedAt + treatment.duration_minutes * MINUTE_MS);
  const slot = formatSlot(start, playbook.business.timezone, lang);
  const message = renderConfirmation(playbook.templates.bookingConfirmation, { customer, treatment: treatment.name, slot });
  const origin = Object.fromEntries(Object.entries(p ?? {}).filter(([k]) => !["action_type", "fields"].includes(k)));
  return {
    kind: "draft",
    payload: {
      ...origin,
      action_type: BOOKING_ACTION_TYPE,
      fields: {
        customer,
        treatment: treatment.name,
        treatment_id: treatment.id,
        price: treatment.price,
        starts_at: start.toISOString(),
        ends_at: end.toISOString(),
        slot,
        message,
      },
    },
  };
}
/**
 * Verified source records for one confirmation draft (design §2.4): the request, the treatment row,
 * the Playbook template, the expected slot text, and the bookings that touch or intersect the draft's
 * window (any status; the overlap rule itself keeps only confirmed ones). The bookings of the task
 * itself are left out so a re-check after the task's own booking exists does not collide with itself.
 */
export async function loadBookingSources(tx: TenantTx, task: TaskRow): Promise<Record<string, unknown>> {
  const treatmentId = readPath(task.payload, "fields.treatment_id");
  const start = instant(readPath(task.payload, "fields.starts_at"));
  const end = instant(readPath(task.payload, "fields.ends_at"));
  const treatment = typeof treatmentId === "string" ? await tx.maybeOne<{ id: string; name: string; duration_minutes: number; price: number }>("select id, name, duration_minutes, price from treatments where id = $1", [treatmentId]) : null;
  const playbook = await getActivePlaybook(tx);
  const lang = await getUiLanguage(tx);
  const clock = await tx.maybeOne<{ now: Date }>("select now() as now"); // database time, never the app clock
  let bookings: BookingSlot[] = [];
  let slot: string | null = null;
  if (!Number.isNaN(start) && !Number.isNaN(end) && start < end) {
    const rows = await tx.query<{ id: string; status: string; starts_at: Date; ends_at: Date }>(
      // Closed window: also returns bookings that merely touch the draft, so the rule decides on the half-open intervals.
      "select id, status, starts_at, ends_at from bookings where ends_at >= $1 and starts_at <= $2 and task_id is distinct from $3 order by starts_at, id",
      [new Date(start), new Date(end), task.id],
    );
    bookings = rows.map((r) => ({ id: r.id, status: r.status, starts_at: r.starts_at.toISOString(), ends_at: r.ends_at.toISOString() }));
    slot = formatSlot(new Date(start), playbook.business.timezone, lang);
  }
  return {
    template: playbook.templates.bookingConfirmation,
    request: { customer_name: readPath(task.payload, "customer_name"), requested_at: readPath(task.payload, "requested_at") },
    treatment: treatment ? { id: treatment.id, name: treatment.name, duration_minutes: treatment.duration_minutes, price: treatment.price } : undefined,
    slot,
    now: clock!.now.toISOString(),
    bookings,
  };
}
const ONLY = [BOOKING_ACTION_TYPE] as const;
const text = (v: unknown) => (typeof v === "string" ? v.trim() : "");
const fidelity = (id: string, field: string, source: string): CheckRule => ({
  id,
  actionTypes: ONLY,
  check: ({ fields, sources }) => {
    const draft = readPath(fields, field);
    const truth = readPath(sources, source);
    if (typeof truth !== "string" || !truth.trim()) return [{ rule: id, field, message: `source value "${source}" is missing; "${field}" cannot be verified` }];
    return typeof draft === "string" && draft.trim() === truth.trim() ? [] : [{ rule: id, field, message: `"${field}" is ${JSON.stringify(draft)} but source "${source}" is ${JSON.stringify(truth)}` }];
  },
});
/** The start equals the requested instant, and the end is the start plus the treatment's duration. */
const windowRule: CheckRule = {
  id: "services.booking.window",
  actionTypes: ONLY,
  check: ({ fields, sources }) => {
    const out: Anomaly[] = [];
    const start = instant(readPath(fields, "starts_at"));
    const end = instant(readPath(fields, "ends_at"));
    const requested = instant(readPath(sources, "request.requested_at"));
    const minutes = readPath(sources, "treatment.duration_minutes");
    if (Number.isNaN(start)) out.push({ rule: "services.booking.window", field: "starts_at", message: '"starts_at" is not a valid date and time' });
    if (Number.isNaN(end)) out.push({ rule: "services.booking.window", field: "ends_at", message: '"ends_at" is not a valid date and time' });
    if (out.length > 0) return out;
    if (Number.isNaN(requested)) return [{ rule: "services.booking.window", field: "starts_at", message: 'source value "request.requested_at" is missing; "starts_at" cannot be verified' }];
    if (typeof minutes !== "number" || !Number.isFinite(minutes)) return [{ rule: "services.booking.window", field: "ends_at", message: 'source value "treatment.duration_minutes" is missing; "ends_at" cannot be verified' }];
    if (start !== requested) out.push({ rule: "services.booking.window", field: "starts_at", message: `"starts_at" is ${new Date(start).toISOString()} but the request asked for ${new Date(requested).toISOString()}` });
    if (end - start !== minutes * MINUTE_MS) out.push({ rule: "services.booking.window", field: "ends_at", message: `the booking lasts ${(end - start) / MINUTE_MS} minutes but the treatment takes ${minutes}` });
    return out;
  },
};
/** The message is exactly the Playbook template filled with the draft's own (verified) fields. */
const messageFromTemplate: CheckRule = {
  id: "services.booking.message",
  actionTypes: ONLY,
  check: ({ fields, sources }) => {
    try {
      const expected = renderConfirmation(readPath(sources, "template"), {
        customer: text(readPath(fields, "customer")),
        treatment: text(readPath(fields, "treatment")),
        slot: text(readPath(fields, "slot")),
      });
      return readPath(fields, "message") === expected ? [] : [{ rule: "services.booking.message", field: "message", message: "the message does not match the Playbook template filled with the draft's fields" }];
    } catch (e) {
      return [{ rule: "services.booking.message", field: "message", message: `the message cannot be verified: ${(e as Error).message}` }];
    }
  },
};
/**
 * The past-slot rule: a requested slot that starts before now (database time) cannot be confirmed.
 * Flagged as an anomaly before Pending Approval, like the overlap flag. Starting exactly now is not past.
 */
export const notInPastRule: CheckRule = {
  id: "services.booking.not_past",
  actionTypes: ONLY,
  check: ({ fields, sources }) => {
    const id = "services.booking.not_past";
    const start = instant(readPath(fields, "starts_at"));
    const now = instant(readPath(sources, "now"));
    if (Number.isNaN(start)) return [{ rule: id, field: "starts_at", message: '"starts_at" is not a valid date and time' }];
    if (Number.isNaN(now)) return [{ rule: id, field: "starts_at", message: 'source value "now" is missing; "starts_at" cannot be checked against the present' }];
    return start < now ? [{ rule: id, field: "starts_at", message: `the requested slot starts at ${new Date(start).toISOString()}, which is in the past` }] : [];
  },
};
/**
 * The overlap rule (Property 6): the draft's half-open interval [starts_at, ends_at) must not
 * intersect any CONFIRMED booking. One anomaly per conflicting booking.
 */
export const noOverlapRule: CheckRule = {
  id: "services.booking.overlap",
  actionTypes: ONLY,
  check: ({ fields, sources }) => {
    const id = "services.booking.overlap";
    const start = instant(readPath(fields, "starts_at"));
    const end = instant(readPath(fields, "ends_at"));
    if (Number.isNaN(start) || Number.isNaN(end) || !(start < end)) return [{ rule: id, field: "starts_at", message: "the booking window is not valid, so overlap with confirmed bookings cannot be ruled out" }];
    const booked = readPath(sources, "bookings");
    if (!Array.isArray(booked)) return [{ rule: id, field: "starts_at", message: 'source value "bookings" is missing; overlap with confirmed bookings cannot be ruled out' }];
    const out: Anomaly[] = [];
    for (const b of booked) {
      if (!isRecord(b) || b.status !== "confirmed") continue; // only confirmed bookings block a slot
      const bs = instant(b.starts_at);
      const be = instant(b.ends_at);
      if (Number.isNaN(bs) || Number.isNaN(be)) {
        out.push({ rule: id, field: "starts_at", message: `confirmed booking ${String(b.id)} has an unreadable time, so overlap cannot be ruled out` });
      } else if (intervalsOverlap(start, end, bs, be)) {
        out.push({ rule: id, field: "starts_at", message: `overlaps confirmed booking ${String(b.id)} (${new Date(bs).toISOString()} to ${new Date(be).toISOString()})` });
      }
    }
    return out;
  },
};
/** The Services Checker rules (registered into the 6.1 registry under pack "services"). */
export const bookingRules: readonly CheckRule[] = [
  requiredFields("services.booking.required", ["customer", "treatment", "treatment_id", "starts_at", "ends_at", "slot", "message"], ONLY),
  fidelity("services.booking.customer", "customer", "request.customer_name"),
  fidelity("services.booking.treatment", "treatment", "treatment.name"),
  fidelity("services.booking.treatment_id", "treatment_id", "treatment.id"),
  windowRule,
  // Founder decision G: the confirmation carries the treatment price from the record; it must equal it exactly.
  numberEquality("services.booking.price", [{ field: "price", source: "treatment.price" }], ONLY),
  fidelity("services.booking.slot", "slot", "slot"),
  messageFromTemplate,
  notInPastRule,
  noOverlapRule,
];
/**
 * Register everything the confirmation draft needs, once (idempotent): the gated action type, the
 * Checker rules and the Booking executor. The approval handler lives in apps/denana-services/src/booking-approval.ts.
 */
export function registerBookingDraft(): void {
  if (!getActionType(BOOKING_ACTION_TYPE)) registerActionType({ type: BOOKING_ACTION_TYPE, gated: true });
  if (!getCheckerPack(SERVICES_CHECKER_PACK)) registerCheckerPack({ packId: SERVICES_CHECKER_PACK, rules: bookingRules, loadSources: loadBookingSources });
  if (!getAgentExecutor(BOOKING_AGENT)) registerAgentExecutor(BOOKING_AGENT, { system: BOOKING_EXECUTOR_SYSTEM, prepare: prepareBookingDraft });
}
