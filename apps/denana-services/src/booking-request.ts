import type { Caller, TenantTx } from "@/server/dal";
import { withTenant } from "@/server/dal";
import { getSpecialist } from "@/server/agents";
import { adapterForTenant, createModelGateway, type ModelGateway } from "@/server/gateway";
import { getActivePlaybook } from "@/server/playbook";
import { executeTask, type ExecutionResult } from "@/server/runtime";
import { createTaskTx, type TaskOrigin, type TaskRow } from "@/server/tasks";
import { BOOKING_AGENT } from "./booking-agent";
import { BOOKING_REQUEST_LIMITS } from "./booking-limits";
/**
 * The booking-request Task (task 13.2, design §2.8 step 1 and amendment #19).
 *
 * ONE creation path serves both entry points: the public intake page and the workspace "simulate
 * request" action. `createBookingRequest` is the only function that builds the task, so the two
 * produce the identical task: same payload shape, same agent (Booking), same initial status
 * (Queued, set by the task pipeline), same pipeline path (the in-request executor, amendment #14).
 * Only the origin and the actor differ, by design (founder decision C, 1 Dec 2026):
 *   intake   -> origin "intake", actor "system" with the stable id `intake:<slug>`
 *   simulate -> origin "direct", actor "owner" with the owner's user id
 *
 * Every field except the four whitelisted submission fields is set by the server. The submission
 * never carries a tenant, an origin, a status or an agent: `parseBookingRequest` drops anything else.
 */
export const BOOKING_REQUEST_KIND = "booking_request";
export { BOOKING_REQUEST_LIMITS };
/** One or more submitted fields are missing or malformed. `fields` names them (the four whitelisted names only). Nothing was written. */
export class InvalidBookingRequestError extends Error {
  constructor(readonly fields: readonly BookingRequestField[]) {
    super(`invalid booking request: ${fields.join(", ")}`);
    this.name = "InvalidBookingRequestError";
  }
}
/** The active Playbook is not a Services Playbook, so there are no bookings to request. Nothing was written. */
export class NotServicesPackError extends Error {
  constructor() {
    super("booking requests are for tenants running the Services pack");
    this.name = "NotServicesPackError";
  }
}
export type BookingRequestField = "customerName" | "treatment" | "requestedAt" | "note";
/** The whitelisted submission: customer name, treatment, requested date/time and an optional note. */
export interface BookingRequestInput {
  customerName: string;
  /** The treatment's name as shown on the page (case-insensitive identity, as in the Playbook). */
  treatment: string;
  /** Local date and time in the business's timezone: `YYYY-MM-DDTHH:mm` (the format of an HTML datetime-local input). */
  requestedAt: string;
  note: string | null;
}
// Control characters (including newlines in single-line fields) are stripped; the note keeps line breaks.
const CONTROL = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g;
const SINGLE_LINE_CONTROL = /[\u0000-\u001F\u007F]/g;
const LOCAL_DATE_TIME = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/;
function isRealLocalDateTime(v: string): boolean {
  const m = LOCAL_DATE_TIME.exec(v);
  if (!m) return false;
  const [y, mo, d, h, mi] = m.slice(1).map(Number);
  const probe = new Date(Date.UTC(y, mo - 1, d, h, mi));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === mo - 1 && probe.getUTCDate() === d && probe.getUTCHours() === h && probe.getUTCMinutes() === mi;
}
/**
 * The whitelist. Reads exactly four keys from the submitted object and discards everything else
 * (unknown keys are ignored, never copied). Throws InvalidBookingRequestError naming the bad fields.
 */
export function parseBookingRequest(raw: unknown): BookingRequestInput {
  const o = raw && typeof raw === "object" && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const bad: BookingRequestField[] = [];
  const text = (v: unknown, single: boolean) => (typeof v === "string" ? v.replace(single ? SINGLE_LINE_CONTROL : CONTROL, single ? " " : "").trim() : "");
  const customerName = text(o.customerName, true);
  if (!customerName || customerName.length > BOOKING_REQUEST_LIMITS.customerName) bad.push("customerName");
  const treatment = text(o.treatment, true);
  if (!treatment || treatment.length > BOOKING_REQUEST_LIMITS.treatment) bad.push("treatment");
  const requestedAt = typeof o.requestedAt === "string" ? o.requestedAt.trim() : "";
  if (!isRealLocalDateTime(requestedAt)) bad.push("requestedAt");
  let note: string | null = null;
  if (o.note !== undefined && o.note !== null) {
    if (typeof o.note !== "string") bad.push("note");
    else {
      const n = text(o.note, false);
      if (n.length > BOOKING_REQUEST_LIMITS.note) bad.push("note");
      else note = n || null;
    }
  }
  if (bad.length > 0) throw new InvalidBookingRequestError(bad);
  return { customerName, treatment, requestedAt, note };
}
export const bookingRequestTitle = (customerName: string, treatmentName: string) => `Booking request: ${customerName} - ${treatmentName}`.slice(0, 200);
/**
 * Build the booking-request task inside the caller's DAL transaction. The treatment must belong to the
 * tenant's own treatments and the tenant's active Playbook must be a Services Playbook; the requested
 * local time is converted to an instant in the business's timezone by the database.
 */
export async function createBookingRequestTx(tx: TenantTx, input: BookingRequestInput, origin: TaskOrigin): Promise<TaskRow> {
  const playbook = await getActivePlaybook(tx);
  if (playbook.pack !== "services") throw new NotServicesPackError();
  const treatment = await tx.maybeOne<{ id: string; name: string; duration_minutes: number }>(
    "select id, name, duration_minutes from treatments where lower(name) = lower($1)",
    [input.treatment],
  );
  if (!treatment) throw new InvalidBookingRequestError(["treatment"]);
  const at = await tx.maybeOne<{ requested_at: Date }>("select ($1::timestamp at time zone $2) as requested_at", [input.requestedAt, playbook.business.timezone]);
  return createTaskTx(tx, {
    title: bookingRequestTitle(input.customerName, treatment.name),
    origin,
    agent: BOOKING_AGENT,
    payload: {
      kind: BOOKING_REQUEST_KIND,
      customer_name: input.customerName,
      treatment_id: treatment.id,
      treatment_name: treatment.name,
      duration_minutes: treatment.duration_minutes,
      requested_at: at!.requested_at.toISOString(),
      note: input.note,
    },
  });
}
/** Builds the gateway for a tenant's model calls. Production: the tenant's configured adapter. Tests inject another. */
export type GatewayFactory = (tenantId: string) => Promise<ModelGateway>;
export const defaultGatewayFactory: GatewayFactory = async (tenantId) => createModelGateway(await adapterForTenant(tenantId));
export interface BookingRequestResult {
  /** The task as created (status Queued), before the executor ran. */
  created: TaskRow;
  /** The executor's outcome. Null when the attempt could not be started (the cron recovery sweep picks the task up). */
  execution: ExecutionResult | null;
}
/**
 * Create the booking-request task and run its first execution attempt in the same request
 * (design amendment #14). The Booking agent's confirmation draft is task 13.3's work: until its
 * executor is registered, the attempt is recorded and the task ends visibly Failed
 * ("no executor is registered for agent booking"), exactly as the runtime treats any such agent.
 * A failure to run the attempt does not undo the accepted submission: the task exists and is audited.
 */
export async function createBookingRequest(
  caller: Caller,
  input: BookingRequestInput,
  origin: TaskOrigin,
  gatewayFor: GatewayFactory = defaultGatewayFactory,
): Promise<BookingRequestResult> {
  const created = await withTenant(caller, (tx) => createBookingRequestTx(tx, input, origin));
  let execution: ExecutionResult | null = null;
  try {
    execution = await executeTask(caller.tenantId, await gatewayFor(caller.tenantId), created.id);
  } catch {
    // The task was created and audited; a task stranded by an interrupted attempt is recovered by the per-minute sweep.
  }
  return { created, execution };
}
/**
 * The equivalence comparison of founder decision C (1 Dec 2026), applied to a task as created:
 *   type            payload.kind
 *   pack            the pack of the task's responsible agent (specialist registry)
 *   payload         the whole payload
 *   initial status  the status at creation
 *   agent           tasks.agent
 * NOT in the set (differ by design): origin, and the actor (created_by and the audit actor).
 */
export interface BookingRequestSignature {
  type: unknown;
  pack: string | null;
  payload: Record<string, unknown>;
  initialStatus: string;
  agent: string;
}
export function bookingRequestSignature(created: Pick<TaskRow, "payload" | "status" | "agent">): BookingRequestSignature {
  return {
    type: (created.payload as Record<string, unknown>)?.kind,
    pack: getSpecialist(created.agent)?.pack ?? null,
    payload: created.payload as Record<string, unknown>,
    initialStatus: created.status,
    agent: created.agent,
  };
}
