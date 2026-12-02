/** Size limits for the booking-request fields, in characters. Pure module: the server and the form both read it. */
export const BOOKING_REQUEST_LIMITS = { customerName: 100, treatment: 100, note: 500, requestedAt: 16 } as const;
/** `payload.kind` of a booking-request task. Lives here (no server imports) so the briefing section can read it without a module cycle. */
export const BOOKING_REQUEST_KIND = "booking_request";
