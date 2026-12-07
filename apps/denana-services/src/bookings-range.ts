import type { Language } from "@/i18n/strings";
/**
 * The Services intent bookings_range (design §2.6 amendment #31, T4-T5). TASK 17.1 STUB: the real
 * implementation lands in task 17.3. Until then these helpers fail, so the range tests fail by design.
 */
export const BOOKING_PERIODS = ["today", "tomorrow", "this_week", "this_month"] as const;
export type BookingPeriod = (typeof BOOKING_PERIODS)[number];
/** An inclusive range of business dates, "YYYY-MM-DD". */
export interface DateRange {
  from: string;
  to: string;
}
/** The period as a date range from the tenant's business date (the date of `now` in `timezone`). Week = Monday to Sunday. */
export function periodToRange(_period: BookingPeriod, _now: Date, _timezone: string): DateRange {
  throw new Error("periodToRange: not implemented (task 17.3)");
}
/** The answer header that shows the range used. */
export function bookingsRangeHeader(_period: BookingPeriod, _range: DateRange, _language: Language): string {
  throw new Error("bookingsRangeHeader: not implemented (task 17.3)");
}
