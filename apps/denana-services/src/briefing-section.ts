import { registerBriefingSection, sectionsForPack } from "@/server/routines/registry";
import { fill, registerSectionRenderer } from "@/server/briefings/render";
import { formatTimestamp } from "@/server/board/history";
import { translate, type StringKey } from "@/i18n/strings";
import { BOOKING_REQUEST_KIND } from "./booking-limits";
/**
 * The Services briefing section "today's bookings and requests" (task 13.5, requirement 7.5).
 * Facts are read from records, never from a model; rendering is the deterministic, bilingual
 * template below, applied at read time to the stored facts (task 10.2 pattern). Registered for the
 * `services` pack only.
 *
 * CONFIRMED  = `bookings` rows with status 'confirmed' whose start falls on the briefing's schedule
 *              date in the tenant's timezone.
 * PENDING    = OPEN booking-request TASKS (not yet decided). FOUNDER DECISION A: no 'requested'
 *              booking rows exist in this lifecycle (a row is created only by the owner's decision,
 *              task 13.4), so a pending request is a booking-request task still awaiting a decision:
 *              status queued, working, in_review, pending_approval, or failed (a failed task can be
 *              retried by the owner). Done, rejected and expired tasks are decided and not listed.
 *              This is the same set the Bookings screen lists as pending.
 */
export const SERVICES_BOOKINGS_SECTION_ID = "services.todays_bookings";
/** The task statuses of an undecided booking request (same as the Bookings screen, `loadBookingsTx`). */
export const OPEN_REQUEST_STATUSES = ["queued", "working", "in_review", "pending_approval", "failed"] as const;
interface ConfirmedRow {
  id: string;
  customer_name: string;
  treatment: string;
  starts_at: Date;
  ends_at: Date;
  task_id: string | null;
}
interface RequestRow {
  id: string;
  status: string;
  payload: Record<string, unknown>;
}
interface Facts {
  confirmed?: { customer: string; treatment: string; starts_at: string; ends_at: string; task_id: string | null }[];
  pending?: { customer: string; treatment: string; requested_at: string; status: string; task_id: string }[];
}
const str = (v: unknown) => (typeof v === "string" ? v : "");
function clock(iso: string, timeZone: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  try {
    return new Intl.DateTimeFormat("en-GB", { hour: "2-digit", minute: "2-digit", hourCycle: "h23", timeZone }).format(d);
  } catch {
    return iso;
  }
}
export function registerServicesBriefingSection(): void {
  if (sectionsForPack("services").some((x) => x.id === SERVICES_BOOKINGS_SECTION_ID)) return;
  registerBriefingSection({
    id: SERVICES_BOOKINGS_SECTION_ID,
    pack: "services",
    order: 100,
    async collect(tx, ctx) {
      const confirmed = await tx.query<ConfirmedRow>(
        `select b.id, b.customer_name, t.name as treatment, b.starts_at, b.ends_at, b.task_id
           from bookings b join treatments t on t.id = b.treatment_id and t.tenant_id = b.tenant_id
          where b.status = 'confirmed' and (b.starts_at at time zone $1)::date = $2::date
          order by b.starts_at, b.id`,
        [ctx.timezone, ctx.scheduleDate],
      );
      const pending = await tx.query<RequestRow>(
        `select id, status, payload from tasks
          where payload->>'kind' = $1 and status = any($2::text[])
          order by created_at, id`,
        [BOOKING_REQUEST_KIND, [...OPEN_REQUEST_STATUSES]],
      );
      return {
        confirmed: confirmed.map((b) => ({ customer: b.customer_name, treatment: b.treatment, starts_at: b.starts_at.toISOString(), ends_at: b.ends_at.toISOString(), task_id: b.task_id })),
        pending: pending.map((r) => ({
          customer: str(r.payload.customer_name),
          treatment: str(r.payload.treatment_name),
          requested_at: str(r.payload.requested_at),
          status: r.status,
          task_id: r.id,
        })),
      } satisfies Facts;
    },
  });
  registerSectionRenderer(SERVICES_BOOKINGS_SECTION_ID, (facts, { lang, timeZone }) => {
    const f = (typeof facts === "object" && facts !== null ? facts : {}) as Facts;
    const confirmed = Array.isArray(f.confirmed) ? f.confirmed : [];
    const pending = Array.isArray(f.pending) ? f.pending : [];
    const t = (k: StringKey) => translate(lang, k);
    return {
      heading: t("briefings.section.servicesBookings" as StringKey),
      summary:
        confirmed.length + pending.length === 0
          ? t("briefings.servicesBookings.none" as StringKey)
          : fill(t("briefings.servicesBookings.summary" as StringKey), { confirmed: confirmed.length, pending: pending.length }),
      items: [
        ...confirmed.map((b) => ({
          taskId: b.task_id ?? undefined,
          text: fill(t("briefings.servicesBookings.confirmed" as StringKey), { time: clock(b.starts_at, timeZone), endTime: clock(b.ends_at, timeZone), customer: b.customer, treatment: b.treatment }),
        })),
        ...pending.map((r) => {
          const at = new Date(r.requested_at);
          return {
            taskId: r.task_id,
            text: fill(t("briefings.servicesBookings.pending" as StringKey), {
              customer: r.customer,
              treatment: r.treatment,
              requestedAt: Number.isNaN(at.getTime()) ? "" : formatTimestamp(at, timeZone, lang),
              status: t(`status.${r.status}` as StringKey),
            }),
          };
        }),
      ],
    };
  });
}
