import { fill } from "@/server/briefings/render";
import type { TenantTx } from "@/server/dal";
import { questionIntentsForPack, registerQuestionIntent, type QuestionContext } from "@/server/questions/registry";
import { translate, type StringKey } from "@/i18n/strings";
import { OPEN_REQUEST_STATUSES } from "./briefing-section";
import { BOOKING_REQUEST_KIND } from "./booking-limits";
import { bookingsRangeIntent } from "./bookings-range";

/**
 * The Services question intent bookings_today (task 16.4, design §2.6 amendment #9, R2). Recognition
 * is pure keyword matching (Indonesian and English, no model). The answer lists, for the tenant's
 * business date (the date of the question's instant in the Playbook timezone, never the UTC date):
 *   - confirmed bookings starting that date, in start order;
 *   - open booking requests (the 13.5 definition: tasks not yet decided) whose requested time falls on that date.
 * Read only: no task is created and nothing is written.
 */
export const SERVICES_PACK = "services";
interface Query {
  text: string;
}
const BOOKING_WORD = /(?<![\p{L}\p{N}])(booking|bookings|booked|book)(?![\p{L}\p{N}])/u;
const TODAY_WORD = /hari\s+ini|(?<![\p{L}\p{N}])todays?(?![\p{L}\p{N}])/u;
const AGENT_WORD = /(?<![\p{L}\p{N}])(agent|agents|agen)(?![\p{L}\p{N}])/u;
const COMMAND_START = /^\s*(kirim|buat|bikin|draft|terima|ubah|ganti|tambah|batalkan|update|set|send|create|make|add|change|cancel|pesan|tulis|write|confirm|konfirmasi)(?![\p{L}\p{N}])/u;

export function recognizeBookingsToday(text: string): Query | null {
  const t = text.toLowerCase().replace(/['’]/g, "");
  if (AGENT_WORD.test(t) || COMMAND_START.test(t)) return null;
  return BOOKING_WORD.test(t) && TODAY_WORD.test(t) ? { text } : null;
}

interface ConfirmedRow {
  customer_name: string;
  treatment: string;
  starts_at: Date;
  ends_at: Date;
}
interface RequestRow {
  payload: Record<string, unknown>;
}
const str = (v: unknown) => (typeof v === "string" ? v : "");
function clock(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(d);
}
const t = (lang: QuestionContext["language"], key: string, values: Record<string, string | number> = {}) => fill(translate(lang, key as StringKey), values);

export const bookingsTodayIntent = {
  pack: SERVICES_PACK,
  id: "bookings_today",
  description: { en: "Today's bookings and pending booking requests.", id: "Booking dan permintaan booking hari ini." },
  recognize: recognizeBookingsToday,
  async answer(tx: TenantTx, _match: Query, ctx: QuestionContext): Promise<string> {
    const businessDate = (await tx.maybeOne<{ d: string }>("select (($1::timestamptz) at time zone $2)::date::text as d", [ctx.now, ctx.timezone]))!.d;
    const confirmed = await tx.query<ConfirmedRow>(
      `select b.customer_name, t.name as treatment, b.starts_at, b.ends_at
         from bookings b join treatments t on t.id = b.treatment_id and t.tenant_id = b.tenant_id
        where b.status = 'confirmed' and (b.starts_at at time zone $1)::date = $2::date
        order by b.starts_at, b.id`,
      [ctx.timezone, businessDate],
    );
    const pending = await tx.query<RequestRow & { requested: Date }>(
      `select payload, (payload->>'requested_at')::timestamptz as requested from tasks
        where payload->>'kind' = $1 and status = any($2::text[])
          and ((payload->>'requested_at')::timestamptz at time zone $3)::date = $4::date
        order by (payload->>'requested_at')::timestamptz, created_at, id`,
      [BOOKING_REQUEST_KIND, [...OPEN_REQUEST_STATUSES], ctx.timezone, businessDate],
    );
    if (confirmed.length + pending.length === 0) return translate(ctx.language, "questions.bookings.none");
    return [
      translate(ctx.language, "questions.bookings.header"),
      ...confirmed.map((b) =>
        t(ctx.language, "questions.bookings.confirmed", { time: clock(b.starts_at, ctx.timezone), endTime: clock(b.ends_at, ctx.timezone), customer: b.customer_name, treatment: b.treatment }),
      ),
      ...pending.map((r) =>
        t(ctx.language, "questions.bookings.pending", { time: clock(r.requested, ctx.timezone), customer: str(r.payload.customer_name), treatment: str(r.payload.treatment_name) }),
      ),
    ].join("\n");
  },
};

/** Registers the Services intent with the question registry (idempotent). Called from the pack composition point. */
export function registerServicesQuestionIntents(): void {
  if (!questionIntentsForPack(SERVICES_PACK).some((i) => i.id === bookingsTodayIntent.id)) registerQuestionIntent(bookingsTodayIntent);
  if (!questionIntentsForPack(SERVICES_PACK).some((i) => i.id === bookingsRangeIntent.id)) registerQuestionIntent(bookingsRangeIntent);
}
