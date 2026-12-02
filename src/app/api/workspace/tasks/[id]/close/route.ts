import { NextResponse } from "next/server";
import { closeFromBoard, describeBoardError } from "@/server/board";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Thin handler: close a Queued or Working task that has no draft yet, with a required reason (design §2.3 amendment). */
export async function POST(req: Request, ctx: { params: Promise<{ id: string }> }) {
  const body = (await req.json().catch(() => null)) as { reason?: unknown } | null;
  try {
    return NextResponse.json(await closeFromBoard(await readSessionToken(), (await ctx.params).id, body?.reason));
  } catch (e) {
    const d = describeBoardError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
