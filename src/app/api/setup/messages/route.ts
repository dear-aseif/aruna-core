import { NextResponse } from "next/server";
import { logServerError } from "@/server/log";
import { setupOwnerFromToken, submitSetupMessage } from "@/server/setup";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
const MAX_LENGTH = 1000;
/** Thin handler: the account comes from the session, the text from the body; the setup service does the rest. */
export async function POST(req: Request) {
  const body = (await req.json().catch(() => null)) as { text?: unknown } | null;
  try {
    const owner = await setupOwnerFromToken(await readSessionToken());
    if (!owner) return NextResponse.json({ error: "unauthenticated" }, { status: 401 });
    if (typeof body?.text !== "string" || body.text.length > MAX_LENGTH) return NextResponse.json({ error: "invalid_input" }, { status: 400 });
    const { reply } = await submitSetupMessage(owner, body.text);
    return NextResponse.json({ reply });
  } catch (e) {
    logServerError("setup.messages.post", e, { tenantId: null, mapped: false, status: 500 });
    throw e;
  }
}
