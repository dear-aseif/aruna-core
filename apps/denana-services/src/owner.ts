import "@/server/packs"; // pack composition point
import { AuthenticationError, resolveSession } from "@/server/auth/service";
import { callerFromAuth, withTenant, type TenantTx } from "@/server/dal";
import { describeBoardError } from "@/server/board/service";
import { formatTimestamp } from "@/server/board/history";
import { getActivePlaybook } from "@/server/playbook";
import { getUiLanguage } from "@/server/settings";
import { ShellForbiddenError } from "@/server/workspace/shell";
import type { TaskStatus } from "@/server/tasks";
import { createBookingRequest, InvalidBookingRequestError, NotServicesPackError, parseBookingRequest, type GatewayFactory, defaultGatewayFactory } from "./booking-request";
/**
 * Owner operations of the Services Bookings screen (task 13.2): the read model and the "simulate
 * request" action. The tenant comes from the session, never from input. Owner sessions only, and
 * only for a tenant whose active pack is services.
 */
export interface BookingTreatment {
  name: string;
  durationMinutes: number;
  price: number;
}
export interface ConfirmedBooking {
  id: string;
  customerName: string;
  treatment: string;
  /** Start and end, formatted in the business timezone. */
  startsAt: string;
  endsAt: string;
}
export interface PendingRequest {
  taskId: string;
  customerName: string;
  treatment: string;
  /** The requested date and time, formatted in the business timezone. */
  requestedAt: string;
  status: TaskStatus;
}
export interface BookingsModel {
  /** Today's confirmed bookings in the business timezone, earliest first. Filled by the approval flow (13.4). */
  confirmedToday: ConfirmedBooking[];
  /** Booking-request tasks that are still open or failed, oldest first. */
  pending: PendingRequest[];
  /** The treatment list the simulate form offers. */
  treatments: BookingTreatment[];
}
/** The simulate action is for owner sessions of a Services tenant. */
async function servicesTx<T>(token: unknown, work: (tx: TenantTx) => Promise<T>): Promise<T> {
  const auth = await resolveSession(token);
  if (!auth) throw new AuthenticationError();
  if (auth.role !== "owner") throw new ShellForbiddenError();
  return withTenant(callerFromAuth(auth), async (tx) => {
    if ((await getActivePlaybook(tx)).pack !== "services") throw new NotServicesPackError();
    return work(tx);
  });
}
export async function loadBookingsTx(tx: TenantTx): Promise<BookingsModel> {
  const tz = (await getActivePlaybook(tx)).business.timezone;
  const lang = await getUiLanguage(tx);
  const confirmed = await tx.query<{ id: string; customer_name: string; treatment: string; starts_at: Date; ends_at: Date }>(
    `select b.id, b.customer_name, t.name as treatment, b.starts_at, b.ends_at
       from bookings b join treatments t on t.id = b.treatment_id and t.tenant_id = b.tenant_id
      where b.status = 'confirmed' and (b.starts_at at time zone $1)::date = (now() at time zone $1)::date
      order by b.starts_at, b.id`,
    [tz],
  );
  const pending = await tx.query<{ id: string; status: TaskStatus; payload: Record<string, unknown> }>(
    `select id, status, payload from tasks
      where payload->>'kind' = 'booking_request' and status in ('queued', 'working', 'in_review', 'pending_approval', 'failed')
      order by created_at, id`,
  );
  const treatments = await tx.query<{ name: string; duration_minutes: number; price: number }>("select name, duration_minutes, price from treatments order by created_at, id");
  const str = (v: unknown) => (typeof v === "string" ? v : "");
  return {
    confirmedToday: confirmed.map((r) => ({
      id: r.id,
      customerName: r.customer_name,
      treatment: r.treatment,
      startsAt: formatTimestamp(r.starts_at, tz, lang),
      endsAt: formatTimestamp(r.ends_at, tz, lang),
    })),
    pending: pending.map((r) => {
      const at = new Date(str(r.payload.requested_at));
      return {
        taskId: r.id,
        customerName: str(r.payload.customer_name),
        treatment: str(r.payload.treatment_name),
        requestedAt: Number.isNaN(at.getTime()) ? "" : formatTimestamp(at, tz, lang),
        status: r.status,
      };
    }),
    treatments: treatments.map((r) => ({ name: r.name, durationMinutes: r.duration_minutes, price: r.price })),
  };
}
export const loadBookings = (token: unknown): Promise<BookingsModel> => servicesTx(token, loadBookingsTx);
export interface SimulateResult {
  task: { id: string; status: string };
}
/**
 * The workspace "simulate request" action: creates the identical booking-request task the public
 * intake creates (`createBookingRequest`), with origin "direct" and the owner as actor, and runs its
 * first execution attempt in this request.
 */
export async function simulateBookingRequest(token: unknown, rawBody: unknown, gatewayFor: GatewayFactory = defaultGatewayFactory): Promise<SimulateResult> {
  const auth = await resolveSession(token);
  if (!auth) throw new AuthenticationError();
  if (auth.role !== "owner") throw new ShellForbiddenError();
  const caller = callerFromAuth(auth);
  const input = parseBookingRequest(rawBody);
  const { created, execution } = await createBookingRequest(caller, input, "direct", gatewayFor);
  return { task: { id: created.id, status: execution?.status ?? created.status } };
}
/** HTTP mapping for the Services routes. Null = not a known error; the caller rethrows. */
export function describeServicesError(e: unknown): { status: number; code: string } | null {
  if (e instanceof NotServicesPackError) return { status: 404, code: "not_found" };
  if (e instanceof InvalidBookingRequestError) return { status: 400, code: "invalid_input" };
  return describeBoardError(e);
}
