import { NextResponse } from "next/server";
import { describeRetailError, recordGoodsReceiptForOwner } from "../../../../../../apps/toko-seragam-retail/src/owner";
import { readSessionToken } from "@/server/workspace/session-cookie";
export const dynamic = "force-dynamic";
/**
 * Thin handler: record one goods receipt (task 12.5 operation). The body is `{ receiptId, poId, lines: [{ po_line_id, qty }] }`;
 * `receiptId` is the idempotency key. The tenant comes from the session.
 */
export async function POST(req: Request) {
  const body = await req.json().catch(() => null);
  try {
    return NextResponse.json(await recordGoodsReceiptForOwner(await readSessionToken(), body));
  } catch (e) {
    const d = describeRetailError(e);
    if (!d) throw e;
    return NextResponse.json({ error: d.code }, { status: d.status });
  }
}
