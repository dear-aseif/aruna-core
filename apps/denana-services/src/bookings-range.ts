import { fill } from "@/server/briefings/render";
import type { TenantTx } from "@/server/dal";
import type { QuestionContext } from "@/server/questions/registry";
import { translate, type Language, type StringKey } from "@/i18n/strings";
import { OPEN_REQUEST_STATUSES } from "./briefing-section";
import { BOOKING_REQUEST_KIND } from "./booking-limits";

/**
 * The Services intent bookings_range (design §2.6 amendment #31, T4-T5). The translator supplies a
 * closed `period`; code turns it into a date range from the tenant's business date (the date of the
 * question's instant in the Playbook timezone, never the UTC date). Week = Monday to Sunday. The answer
 * is deterministic (no model call), shows the range used in its header, and writes nothing.
 */
export const BOOKING_PERIODS = ["today", "tomorrow", "this_week", "this_month"] as const;
export type BookingPeriod = (typeof BOOKING_PERIODS)[number];
/** An inclusive range of business dates, "YYYY-MM-DD". */
export interface DateRange {
  from: string;
  to: string;
}

const DAY_MS = 86_400_000;
const iso = (ms: number) => new Date(ms).toISOString().slice(0, 10);
const parse = (d: string) => Date.parse(`${d}T00:00:00Z`);

function businessDate(now: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-CA", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" }).format(now);
}

/** The period as a date range from the tenant's business date (the date of `now` in `timezone`). Week = Monday to Sunday. */
export function periodToRange(period: BookingPeriod, now: Date, timezone: string): DateRange {
  const today = businessDate(now, timezone);
  const ms = parse(today);
  switch (period) {
    case "today":
      return { from: today, to: today };
    case "tomorrow": {
      const d = iso(ms + DAY_MS);
      return { from: d, to: d };
    }
    case "this_week": {
      const sinceMonday = (new Date(ms).getUTCDay() + 6) % 7;
      return { from: iso(ms - sinceMonday * DAY_MS), to: iso(ms + (6 - sinceMonday) * DAY_MS) };
    }
    case "this_month": {
      const [y, m] = today.split("-").map(Number);
      return { from: `${today.slice(0, 8)}01`, to: iso(Date.UTC(y, m, 1) - DAY_MS) };
    }
  }
}

const t = (lang: Language, key: string, values: Record<string, string | number> = {}) => fill(translate(lang, key as StringKey), values);
const rangeText = (r: DateRange) => (r.from === r.to ? r.from : `${r.from} - ${r.to}`);

/** The answer header that shows the range used. */
export function bookingsRangeHeader(period: BookingPeriod, range: DateRange, language: Language): string {
  return t(language, `questions.range.${period}`, { range: rangeText(range) });
}

interface ConfirmedRow {
  customer_name: string;
  treatment: string;
  starts_at: Date;
  ends_at: Date;
  day: string;
}
interface RequestRow {
  payload: Record<string, unknown>;
  requested: Date;
  day: string;
}
const str = (v: unknown) => (typeof v === "string" ? v : "");
function clock(d: Date, timeZone: string): string {
  return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(d);
}

export interface RangeMatch {
  period: BookingPeriod;
}

export const bookingsRangeIntent = {
  pack: "services",
  id: "bookings_range",
  description: {
    en: "Bookings and pending booking requests for a period: today, tomorrow, this week or this month.",
    id: "Booking dan permintaan booking untuk satu periode: hari ini, besok, pekan ini atau bulan ini.",
  },
  params: { name: "period", values: BOOKING_PERIODS },
  /** Reached only through the translator; never matched by keywords. */
  recognize: (): RangeMatch | null => null,
  async answer(tx: TenantTx, match: RangeMatch, ctx: QuestionContext): Promise<string> {
    if (!BOOKING_PERIODS.includes(match.period)) throw new Error(`bookings_range: unknown period ${String(match.period)}`);
    const range = periodToRange(match.period, ctx.now, ctx.timezone);
    const confirmed = await tx.query<ConfirmedRow>(
      `select b.customer_name, t.name as treatment, b.starts_at, b.ends_at,
              ((b.starts_at at time zone $1)::date)::text as day
         from bookings b join treatments t on t.id = b.treatment_id and t.tenant_id = b.tenant_id
        where b.status = 'confirmed'
          and (b.starts_at at time zone $1)::date between $2::date and $3::date
        order by b.starts_at, b.id`,
      [ctx.timezone, range.from, range.to],
    );
    const pending = await tx.query<RequestRow>(
      `select payload, (payload->>'requested_at')::timestamptz as requested,
              (((payload->>'requested_at')::timestamptz at time zone $3)::date)::text as day
         from tasks
        where payload->>'kind' = $1 and status = any($2::text[])
          and ((payload->>'requested_at')::timestamptz at time zone $3)::date between $4::date and $5::date
        order by (payload->>'requested_at')::timestamptz, created_at, id`,
      [BOOKING_REQUEST_KIND, [...OPEN_REQUEST_STATUSES], ctx.timezone, range.from, range.to],
    );
    if (confirmed.length + pending.length === 0) return t(ctx.language, "questions.range.none", { range: rangeText(range) });
    return [
      bookingsRangeHeader(match.period, range, ctx.language),
      ...confirmed.map((b) =>
        t(ctx.language, "questions.range.confirmed", { date: b.day, time: clock(b.starts_at, ctx.timezone), endTime: clock(b.ends_at, ctx.timezone), customer: b.customer_name, treatment: b.treatment }),
      ),
      ...pending.map((r) =>
        t(ctx.language, "questions.range.pending", { date: r.day, time: clock(r.requested, ctx.timezone), customer: str(r.payload.customer_name), treatment: str(r.payload.treatment_name) }),
      ),
    ].join("\n");
  },
};
