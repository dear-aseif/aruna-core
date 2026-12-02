import "@/server/packs"; // pack composition point: the Booking specialist and the pack registry
import { withTenant, type Caller } from "@/server/dal";
import { lookupIntakeTenant } from "@/server/db";
import { getActivePlaybook } from "@/server/playbook";
import { getUiLanguage } from "@/server/settings";
import type { Language } from "@/i18n/strings";
import { createBookingRequest, parseBookingRequest, defaultGatewayFactory, type GatewayFactory } from "./booking-request";
/**
 * The public booking intake (task 13.2, design §2.8, amendment #19). It is the single unauthenticated
 * write path in the system. The contract, enforced here and nowhere else:
 *
 *  - It may ONLY create a booking-request Task for the tenant the slug identifies, and it reads nothing
 *    else. The slug lookup (`aruna_intake_lookup`, migration 0014) returns only the tenant id, the
 *    business name, the active pack and the status; the page data is the business name and the treatment list.
 *  - Submitted fields are whitelisted (`parseBookingRequest`): customer name, treatment, requested
 *    date/time and an optional note. Anything else is discarded.
 *  - The treatment must be one of that tenant's own treatments, and the tenant's pack must be Services.
 *  - Tenant, origin, status and agent are set by the server. The caller below is built from the lookup
 *    result, never from the submission.
 *  - Submissions are size-limited (the HTTP layer, `intake-http.ts`) and rate-limited per slug (`createRateLimiter`).
 *  - The result carries no private data: success is just `{ ok: true }`.
 *
 * TENANT-STATUS CHECK (pack checklist item x, design amendment #17): this endpoint does its OWN check on
 * top of the core's. A tenant whose status is not `active` (deactivated, or not yet activated) refuses
 * every submission here, before anything is written. It does not rely on the database write guard.
 */
/** The slug is unknown, or the tenant has no Services intake. The HTTP layer answers 404 for this and for IntakeClosedError alike. */
export class IntakeNotFoundError extends Error {
  constructor() {
    super("no intake page for that slug");
    this.name = "IntakeNotFoundError";
  }
}
/** The slug is known, but the tenant is not active (for example deactivated): it accepts no submissions. Nothing was written. */
export class IntakeClosedError extends Error {
  constructor(readonly status: string) {
    super(`intake is closed (tenant status: ${status})`);
    this.name = "IntakeClosedError";
  }
}
/** The slug has used up its submissions for the current window. Nothing was written. */
export class IntakeRateLimitedError extends Error {
  constructor(readonly retryAfterSeconds: number) {
    super("too many submissions for this intake page");
    this.name = "IntakeRateLimitedError";
  }
}
/** The submission body is larger than the limit. Nothing was written. */
export class IntakeTooLargeError extends Error {
  constructor() {
    super("submission is too large");
    this.name = "IntakeTooLargeError";
  }
}
export const INTAKE_LIMITS = {
  /** Largest accepted request body, bytes. The four whitelisted fields at their own limits fit in well under half of it. */
  maxBodyBytes: 4096,
  /** Submissions accepted per slug per window. */
  maxPerWindow: 10,
  windowMs: 10 * 60 * 1000,
} as const;
const SLUG = /^[a-z0-9]+(-[a-z0-9]+)*$/;
const MAX_SLUG_LENGTH = 63;
export interface RateLimiter {
  /** Counts one attempt for `key`. Returns 0 when it is allowed, else the seconds until the oldest attempt leaves the window. */
  hit(key: string): number;
}
/** Sliding-window limiter, in memory. One process serves the deployment (single Lightsail instance); a restart resets it. */
export function createRateLimiter(opts: { limit: number; windowMs: number; now?: () => number }): RateLimiter {
  const now = opts.now ?? Date.now;
  const seen = new Map<string, number[]>();
  return {
    hit(key) {
      const t = now();
      const recent = (seen.get(key) ?? []).filter((x) => t - x < opts.windowMs);
      if (recent.length >= opts.limit) {
        seen.set(key, recent);
        return Math.max(1, Math.ceil((recent[0] + opts.windowMs - t) / 1000));
      }
      recent.push(t);
      seen.set(key, recent);
      return 0;
    },
  };
}
/** The process-wide limiter. Keys are slugs that resolved to a tenant, so the map is bounded by the number of tenants. */
export const intakeLimiter = createRateLimiter({ limit: INTAKE_LIMITS.maxPerWindow, windowMs: INTAKE_LIMITS.windowMs });
export interface IntakePageData {
  businessName: string;
  language: Language;
  treatments: { name: string; durationMinutes: number; price: number }[];
}
interface IntakeTenant {
  tenantId: string;
  businessName: string;
}
/** Slug -> tenant, applying the endpoint's own tenant-status and pack checks. Throws IntakeNotFoundError / IntakeClosedError. */
async function resolveIntakeTenant(slug: unknown): Promise<IntakeTenant> {
  if (typeof slug !== "string" || slug.length > MAX_SLUG_LENGTH || !SLUG.test(slug)) throw new IntakeNotFoundError();
  const t = await lookupIntakeTenant(slug);
  if (!t || t.activePack !== "services") throw new IntakeNotFoundError();
  if (t.status !== "active") throw new IntakeClosedError(t.status);
  return { tenantId: t.tenantId, businessName: t.businessName };
}
const intakeCaller = (tenantId: string, slug: string): Caller => ({ tenantId, actor: "system", actorId: `intake:${slug}` });
/** What the public page shows: the business name and its treatment list (and the tenant's language). Nothing else. */
export async function loadIntakePage(slug: unknown): Promise<IntakePageData> {
  const tenant = await resolveIntakeTenant(slug);
  return withTenant(intakeCaller(tenant.tenantId, slug as string), async (tx) => {
    if ((await getActivePlaybook(tx)).pack !== "services") throw new IntakeNotFoundError();
    const treatments = await tx.query<{ name: string; duration_minutes: number; price: number }>(
      "select name, duration_minutes, price from treatments order by created_at, id",
    );
    return {
      businessName: tenant.businessName,
      language: await getUiLanguage(tx),
      treatments: treatments.map((r) => ({ name: r.name, durationMinutes: r.duration_minutes, price: r.price })),
    };
  });
}
/**
 * Accept one intake submission: check the tenant, rate-limit the slug, whitelist the body, and create the
 * booking-request task (origin "intake") through the shared creation path, running its first execution
 * attempt in this request. Returns nothing: the caller learns only that it was accepted.
 */
export async function submitIntake(
  slug: unknown,
  rawBody: unknown,
  opts: { limiter?: RateLimiter; gatewayFor?: GatewayFactory } = {},
): Promise<void> {
  const tenant = await resolveIntakeTenant(slug); // unknown slug, wrong pack, or a tenant that is not active: refused before anything else
  const wait = (opts.limiter ?? intakeLimiter).hit(slug as string);
  if (wait > 0) throw new IntakeRateLimitedError(wait);
  const input = parseBookingRequest(rawBody); // whitelist: anything not in the four fields is dropped here
  await createBookingRequest(intakeCaller(tenant.tenantId, slug as string), input, "intake", opts.gatewayFor ?? defaultGatewayFactory);
}
