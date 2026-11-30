import { NextResponse } from "next/server";
import { describeRetailError, editProductForOwner } from "../../../../../../../../apps/toko-seragam-retail/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: edit a product's name (audited by the server). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const body = (await req.json().catch(() => null)) as { name?: unknown } | null;
  try {
    return NextResponse.json(await editProductForOwner(await readSessionToken(), (await ctx.params).id, { name: body?.name }));
  } catch (e) {
    const d = describeRetailError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
