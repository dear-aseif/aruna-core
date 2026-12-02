import { NextResponse } from "next/server";
import { describeServicesError, loadBookings } from "../../../../../../apps/denana-services/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: today's confirmed bookings, pending requests and the treatment list. */
export async function GET() {
  try {
    return NextResponse.json(await loadBookings(await readSessionToken()));
  } catch (e) {
    const d = describeServicesError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
