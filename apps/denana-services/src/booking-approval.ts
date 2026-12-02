import { ActionRefusedError, getActionHandler, registerActionHandler, type ActionContext, type RejectContext } from "@/server/approvals/actions";
import { readPath, type Anomaly } from "@/server/checker";
import { BOOKING_ACTION_TYPE, bookingRules, loadBookingSources } from "./booking-draft";
/**
 * Approval outcomes of the booking confirmation (task 13.4, requirements 7.4, design §2.8 step 4).
 *
 * FOUNDER DECISION A: no `bookings` row exists before the owner decides. The approval handler CREATES
 * the row inside the approval transaction with its final status:
 *   approve -> 'confirmed'
 *   reject  -> 'rejected' with `reject_reason`
 * An Expired or Failed request task never reaches a handler, so it leaves no row. No other status
 * transition exists (the 'requested' status is never written by this flow).
 *
 * Both handlers run on the gate's DAL transaction (`ctx.tx`), under the task row lock. The booking row,
 * its audit entry, the task transition and the `approval.decision` entry therefore commit or roll back
 * together, and the approval is bound to the checked revision by the gate (task 6.3 contract).
 *
 * RE-VALIDATION. Before the insert, every Booking rule (overlap, price, window, slot text, template,
 * past slot...) is re-run against fresh records inside the approval transaction. If a conflicting
 * confirmed booking has appeared since the Checker passed, the confirmation is REFUSED with
 * `SlotTakenError`; it is never forced through. The exclusion constraint of migration 0013 is the
 * backstop for a race the pre-check cannot see (two approvals committing at once): its violation
 * (SQLSTATE 23P01) is converted to the same `SlotTakenError`, never an unhandled 500.
 *
 * A refusal rolls the whole approval transaction back, so the task stays Pending Approval, unchanged
 * (the state machine has no other edge out of Pending Approval for this case, and none is introduced).
 * The gate then records the refusal in its own short transaction as an `approval.decision` entry with
 * outcome "blocked" and the reason, so the attempt is visible in the task's audit trail.
 *
 * PAYMENT (C3): confirming a booking records the booking only. This handler declares no `payment`
 * spec and writes no payment state; the price on the draft is a verified fact, nothing more.
 */
export const BOOKING_CONFIRMED_AUDIT_TYPE = "services.booking_confirmed";
export const BOOKING_REJECTED_AUDIT_TYPE = "services.booking_rejected";
export const BOOKING_OVERLAP_RULE = "services.booking.overlap";
/** Stored when the owner rejects without typing a reason: the column requires a non-empty reason on every rejected row. */
export const NO_REASON_GIVEN = "No reason given";
/** Postgres exclusion_violation. */
const EXCLUSION_VIOLATION = "23P01";
/** A conflicting confirmed booking occupies the slot. Nothing was confirmed; the task is left Pending Approval. */
export class SlotTakenError extends ActionRefusedError {
  constructor(readonly conflicts: readonly string[]) {
    super(`the time slot is taken by another confirmed booking: ${conflicts.join("; ")}`, "slot_taken", true);
    this.name = "SlotTakenError";
  }
}
/** The records changed after the draft was checked (price, treatment, past slot...). Nothing was confirmed. */
export class BookingRecordsChangedError extends ActionRefusedError {
  constructor(readonly anomalies: readonly Anomaly[]) {
    super(`the booking records changed since the draft was checked: ${anomalies.map((a) => a.message).join("; ")}`, undefined, true);
    this.name = "BookingRecordsChangedError";
  }
}
const str = (v: unknown) => (typeof v === "string" ? v : "");
function bookingValues(fields: Record<string, unknown>) {
  return {
    customer_name: str(readPath(fields, "customer")),
    treatment_id: str(readPath(fields, "treatment_id")),
    starts_at: str(readPath(fields, "starts_at")),
    ends_at: str(readPath(fields, "ends_at")),
  };
}
/** Approval handler: re-validate the slot, then create the one CONFIRMED booking row for this task. */
export async function confirmBooking(ctx: ActionContext): Promise<Record<string, unknown>> {
  const { tx, task, fields } = ctx;
  const sources = await loadBookingSources(tx, task);
  const drift = bookingRules.flatMap((r) => r.check({ fields, sources }));
  const overlaps = drift.filter((a) => a.rule === BOOKING_OVERLAP_RULE);
  if (overlaps.length > 0) throw new SlotTakenError(overlaps.map((a) => a.message));
  if (drift.length > 0) throw new BookingRecordsChangedError(drift);
  let row: { id: string };
  try {
    row = await tx.insert<{ id: string }>("bookings", { ...bookingValues(fields), status: "confirmed", task_id: task.id });
  } catch (e) {
    if ((e as { code?: string })?.code === EXCLUSION_VIOLATION) throw new SlotTakenError(["a booking confirmed at the same moment occupies the slot"]);
    throw e;
  }
  await tx.audit(
    BOOKING_CONFIRMED_AUDIT_TYPE,
    { booking_id: row.id, revision: ctx.revision, treatment_id: readPath(fields, "treatment_id"), starts_at: readPath(fields, "starts_at"), ends_at: readPath(fields, "ends_at"), decided_by: ctx.decidedBy },
    task.id,
  );
  return { bookingId: row.id, status: "confirmed" };
}
/** Rejection handler: create the one REJECTED booking row carrying the owner's reason, in the rejection transaction. */
export async function recordBookingRejection(ctx: RejectContext): Promise<void> {
  const { tx, task } = ctx;
  const raw = readPath(task.payload, "fields");
  const fields = typeof raw === "object" && raw !== null && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const reason = ctx.reason ?? NO_REASON_GIVEN;
  const row = await tx.insert<{ id: string }>("bookings", { ...bookingValues(fields), status: "rejected", reject_reason: reason, task_id: task.id });
  await tx.audit(
    BOOKING_REJECTED_AUDIT_TYPE,
    { booking_id: row.id, revision: ctx.revision, reason, reason_given: ctx.reason !== undefined, decided_by: ctx.decidedBy },
    task.id,
  );
}
/** Register the approval handler once (idempotent). `cancel` is deliberately absent: expiry leaves no row. */
export function registerBookingApproval(): void {
  if (getActionHandler(BOOKING_ACTION_TYPE)) return;
  registerActionHandler({ type: BOOKING_ACTION_TYPE, gated: true, execute: confirmBooking, onReject: recordBookingRejection });
}
