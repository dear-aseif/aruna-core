import { redirect } from "next/navigation";
import { AuthenticationError } from "@/server/auth";
import { ShellForbiddenError } from "@/server/workspace";
import { readSessionToken } from "@/server/workspace/session-cookie";
import { loadBookings } from "../owner";
import { BookingsView } from "./bookings-view";
/** Server components for the Services screens; `src/app/(workspace)/p/[screen]/page.tsx` renders them. */
async function guarded<T>(load: (token: unknown) => Promise<T>): Promise<T> {
  try {
    return await load(await readSessionToken());
  } catch (e) {
    if (e instanceof AuthenticationError || e instanceof ShellForbiddenError) redirect("/sign-in");
    throw e;
  }
}
export async function BookingsScreen() {
  return <BookingsView model={await guarded(loadBookings)} />;
}
const SCREENS = { bookings: BookingsScreen } as const;
/** The Services screen for a `/p/<screen>` slug, or null when it is not one. The page calls this for Services tenants only. */
export function servicesScreen(slug: string) {
  const Screen = Object.hasOwn(SCREENS, slug) ? SCREENS[slug as keyof typeof SCREENS] : null;
  return Screen ? <Screen /> : null;
}
