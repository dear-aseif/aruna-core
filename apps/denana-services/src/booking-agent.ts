import { getSpecialist, registerSpecialist } from "@/server/agents";
/** The Booking specialist's stable agent id (tasks.agent, threads.agent). One specialist thread per pack. */
export const BOOKING_AGENT = "booking";
/** Words that send an owner's Maestro message to the Booking specialist (English and Indonesian), as Stock routing in 12.4. */
export const BOOKING_KEYWORDS = ["booking", "bookings", "book", "appointment", "appointments", "reservation", "jadwal", "janji", "reservasi", "pesan jadwal", "pemesanan", "temu janji"] as const;
/**
 * Register the Booking specialist's identity once (idempotent), task 8.1 registry. Its executor
 * (the confirmation draft) lands in task 13.3 through `registerAgentExecutor`.
 */
export function registerBookingSpecialist(): void {
  if (!getSpecialist(BOOKING_AGENT)) registerSpecialist({ id: BOOKING_AGENT, pack: "services", label: "Booking", keywords: BOOKING_KEYWORDS });
}
