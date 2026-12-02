import { getSpecialist, registerSpecialist } from "@/server/agents";
/** The Booking specialist's stable agent id (tasks.agent, threads.agent). One specialist thread per pack. */
export const BOOKING_AGENT = "booking";
/**
 * Register the Booking specialist's identity once (idempotent), task 8.1 registry. Its executor
 * (the confirmation draft) lands in task 13.3 through `registerAgentExecutor`.
 */
export function registerBookingSpecialist(): void {
  if (!getSpecialist(BOOKING_AGENT)) registerSpecialist({ id: BOOKING_AGENT, pack: "services", label: "Booking" });
}
