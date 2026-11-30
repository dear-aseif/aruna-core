import { NextResponse } from "next/server";
import { describeRetailError, setStockForOwner } from "../../../../../../../apps/toko-seragam-retail/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: set one variant's stock through the stock service. Only the quantity comes from the body. */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const body = (await req.json().catch(() => null)) as { quantity?: unknown } | null;
  try {
    return NextResponse.json(await setStockForOwner(await readSessionToken(), (await ctx.params).id, body?.quantity));
  } catch (e) {
    const d = describeRetailError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
