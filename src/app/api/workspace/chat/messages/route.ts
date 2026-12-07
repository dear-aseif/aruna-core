import { NextResponse } from "next/server";
import { resolveSession } from "@/server/auth/service";
import { sendChatMessage } from "@/server/chat";
import { logServerError } from "@/server/log";
import { describeOwnerError } from "@/server/workspace/owner-errors";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/** Best effort: the tenant behind the session, for the log only. Never throws. */
async function tenantOf(token: string | undefined): Promise<string | null> {
  try {
    return (await resolveSession(token))?.tenantId ?? null;
  } catch {
    return null;
  }
}
/** Thin handler: the chat service routes the message (question to the Maestro, anything else to a command). */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { threadId?: unknown; body?: unknown } | null;
  let token: string | undefined;
  try {
    token = await readSessionToken();
    return NextResponse.json(await sendChatMessage(token, { threadId: body?.threadId, body: body?.body }));
  } catch (e) {
    const d = describeOwnerError(e);
    logServerError("chat.messages.post", e, {
      tenantId: await tenantOf(token),
      threadId: typeof body?.threadId === "string" ? body.threadId : null,
      mapped: d !== null,
      status: d?.status ?? 500,
    });
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
