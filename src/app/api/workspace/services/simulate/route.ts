import { NextResponse } from "next/server";
import { describeServicesError, simulateBookingRequest } from "../../../../../../apps/denana-services/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: the workspace "simulate request" action creates the same booking-request task as the public intake. */
export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  try {
    return NextResponse.json(await simulateBookingRequest(await readSessionToken(), body));
  } catch (e) {
    const d = describeServicesError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
