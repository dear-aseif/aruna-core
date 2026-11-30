import { NextResponse } from "next/server";
import { describeRetailError, loadCatalog } from "../../../../../../apps/toko-seragam-retail/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: the Retail catalog of the session's tenant. */
export async function GET() {
  try {
    return NextResponse.json(await loadCatalog(await readSessionToken()));
  } catch (e) {
    const d = describeRetailError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
