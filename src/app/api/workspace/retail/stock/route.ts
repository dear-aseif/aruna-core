import { NextResponse } from "next/server";
import { describeRetailError, loadStock } from "../../../../../../apps/toko-seragam-retail/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: stock per variant, with low-stock flags at the tenant's Playbook threshold. */
export async function GET() {
  try {
    return NextResponse.json(await loadStock(await readSessionToken()));
  } catch (e) {
    const d = describeRetailError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
