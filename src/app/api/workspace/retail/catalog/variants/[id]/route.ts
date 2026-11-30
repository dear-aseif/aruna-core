import { NextResponse } from "next/server";
import { describeRetailError, editVariantForOwner } from "../../../../../../../../apps/toko-seragam-retail/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: edit a variant's size, colour and SKU (audited by the server). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const body = (await req.json().catch(() => null)) as { size?: unknown; colour?: unknown; sku?: unknown } | null;
  try {
    return NextResponse.json(
      await editVariantForOwner(await readSessionToken(), (await ctx.params).id, { size: body?.size, colour: body?.colour, sku: body?.sku }),
    );
  } catch (e) {
    const d = describeRetailError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
