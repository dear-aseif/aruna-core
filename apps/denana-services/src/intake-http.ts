import { NextResponse } from "next/server";
import { TenantDeactivatedError } from "@/server/db";
import { InvalidBookingRequestError } from "./booking-request";
import {
  INTAKE_LIMITS,
  IntakeClosedError,
  IntakeNotFoundError,
  IntakeRateLimitedError,
  IntakeTooLargeError,
  loadIntakePage,
  submitIntake,
} from "./intake";
/**
 * HTTP side of the public intake (task 13.2). The `src/app/api/intake/[slug]` route imports these two
 * handlers and does nothing else. Responses never carry private data: GET returns only the public
 * intake data, POST returns `{ ok: true }` or `{ error: <code> }` (plus the invalid field names, which are
 * the submitter's own four whitelisted names). An unknown slug and a closed (deactivated) tenant answer
 * the same 404, so the endpoint does not reveal which slugs belong to which tenants.
 */
const json = (body: unknown, status: number, headers?: Record<string, string>) =>
  NextResponse.json(body, { status, headers: { "cache-control": "no-store", ...headers } });
/** Reads at most `max` bytes of the request body; throws IntakeTooLargeError as soon as the limit is passed. */
export async function readLimitedBody(req: Request, max: number): Promise<string> {
  const declared = Number(req.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) throw new IntakeTooLargeError();
  if (!req.body) return "";
  const reader = req.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => {});
      throw new IntakeTooLargeError();
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString("utf8");
}
export async function handleIntakeGet(slug: string): Promise<Response> {
  try {
    return json(await loadIntakePage(slug), 200);
  } catch (e) {
    if (e instanceof IntakeNotFoundError || e instanceof IntakeClosedError) return json({ error: "not_found" }, 404);
    throw e;
  }
}
export async function handleIntakePost(slug: string, req: Request, opts: Parameters<typeof submitIntake>[2] = {}): Promise<Response> {
  try {
    const text = await readLimitedBody(req, INTAKE_LIMITS.maxBodyBytes);
    let body: unknown;
    try {
      body = JSON.parse(text);
    } catch {
      body = null;
    }
    await submitIntake(slug, body, opts);
    return json({ ok: true }, 201);
  } catch (e) {
    if (e instanceof IntakeNotFoundError || e instanceof IntakeClosedError || e instanceof TenantDeactivatedError) return json({ error: "not_found" }, 404);
    if (e instanceof IntakeTooLargeError) return json({ error: "too_large" }, 413);
    if (e instanceof IntakeRateLimitedError) return json({ error: "rate_limited" }, 429, { "retry-after": String(e.retryAfterSeconds) });
    if (e instanceof InvalidBookingRequestError) return json({ error: "invalid_input", fields: e.fields }, 400);
    throw e;
  }
}
