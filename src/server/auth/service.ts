import { createHash, randomBytes } from "node:crypto";
import type { PoolClient } from "pg";
import { withAccountSession, withLocalSetting, withTenantSession } from "../db";
import { dummyHash, MAX_PASSWORD_LENGTH, verifyPassword } from "./password";

/** Absolute session lifetime (no sliding renewal). Decision recorded in the task 2.2 report. */
export const SESSION_TTL_SECONDS = 14 * 24 * 60 * 60;

export type ProfileRole = "owner" | "operator";

/** The server-resolved identity of a request. The tenant here comes from the database only. */
export interface AuthContext {
  sessionId: string;
  userId: string;
  tenantId: string;
  role: ProfileRole;
  email: string;
}

export interface SignInResult {
  sessionToken: string;
  expires: Date;
  context: AuthContext;
}

export function normalizeEmail(email: unknown): string | null {
  if (typeof email !== "string") return null;
  const e = email.trim().toLowerCase();
  return e.length > 0 && e.length <= 320 ? e : null;
}

export function hashSessionToken(token: string): string {
  return createHash("sha256").update(token).digest("hex");
}

function newSessionToken(): string {
  return randomBytes(32).toString("base64url");
}

interface ProfileRow {
  user_id: string;
  /** Null for an account that has no tenant yet (task 18.2, design amendment #32 S1). */
  tenant_id: string | null;
  email: string;
  password_hash: string;
  role: ProfileRole;
}

/**
 * Credentials sign-in. Order (design auth contract):
 *  1. resolve the profile by email through the profiles_login_lookup policy
 *     (app.login_email set inside one transaction);
 *  2. verify the argon2id hash;
 *  3. take the tenant FROM THE PROFILE ROW and create the session inside that tenant's session.
 * The only client inputs are email and password. Every failure returns null, with no
 * distinction between unknown email, wrong password, and inactive tenant.
 */
export async function signInWithPassword(emailInput: unknown, password: unknown): Promise<SignInResult | null> {
  const profile = await verifiedProfile(emailInput, password);
  return profile?.tenant_id ? createTenantSession(profile as ProfileRow & { tenant_id: string }) : null;
}
/** Steps 1 and 2: the profile for these credentials, or null (unknown email and wrong password are not told apart). */
async function verifiedProfile(emailInput: unknown, password: unknown): Promise<ProfileRow | null> {
  const email = normalizeEmail(emailInput);
  const passwordOk = typeof password === "string" && password.length > 0 && password.length <= MAX_PASSWORD_LENGTH;
  if (!email || !passwordOk) return null;
  const profile = await withLocalSetting("app.login_email", email, async (c) => {
    const r = await c.query<ProfileRow>(
      "select user_id, tenant_id, email, password_hash, role from profiles where email = $1",
      [email],
    );
    return r.rows[0] ?? null;
  });
  const verified = await verifyPassword(profile?.password_hash ?? (await dummyHash()), password as string);
  return profile && verified ? profile : null;
}
async function createTenantSession(profile: ProfileRow & { tenant_id: string }): Promise<SignInResult | null> {
  const token = newSessionToken();
  const created = await withTenantSession(profile.tenant_id, async (c) => {
    const t = await c.query<{ status: string }>("select status from tenants where id = app_tenant_id()");
    if (t.rows[0]?.status !== "active") return null;
    const s = await c.query<{ id: string; expires_at: Date }>(
      `insert into sessions (tenant_id, user_id, session_token_hash, expires_at)
       values ($1, $2, $3, now() + make_interval(secs => $4))
       returning id, expires_at`,
      [profile.tenant_id, profile.user_id, hashSessionToken(token), SESSION_TTL_SECONDS],
    );
    return s.rows[0];
  });
  if (!created) return null;
  return {
    sessionToken: token,
    expires: created.expires_at,
    context: {
      sessionId: created.id,
      userId: profile.user_id,
      tenantId: profile.tenant_id,
      role: profile.role,
      email: profile.email,
    },
  };
}
/** An account that signed in before it has a tenant (design amendment #32 S1). It can reach the setup thread and nothing else. */
export interface AccountContext {
  sessionId: string;
  accountId: string;
  email: string;
}
export interface AccountSignInResult {
  sessionToken: string;
  expires: Date;
  context: AccountContext;
}
async function createAccountSession(profile: ProfileRow): Promise<AccountSignInResult | null> {
  if (profile.tenant_id !== null || profile.role !== "owner") return null;
  const token = newSessionToken();
  const row = await withAccountSession(profile.user_id, async (c) => {
    const s = await c.query<{ id: string; expires_at: Date }>(
      `insert into sessions (tenant_id, user_id, session_token_hash, expires_at)
       values (null, $1, $2, now() + make_interval(secs => $3))
       returning id, expires_at`,
      [profile.user_id, hashSessionToken(token), SESSION_TTL_SECONDS],
    );
    return s.rows[0];
  });
  return { sessionToken: token, expires: row.expires_at, context: { sessionId: row.id, accountId: profile.user_id, email: profile.email } };
}
/**
 * The credentials path used by Auth.js: the same email and password check for every account. An account with
 * a tenant gets its tenant session exactly as before; an owner account without a tenant gets an account session
 * that resolves only through `resolveAccountSession` (and to nothing in `resolveSession`).
 */
export async function signInAny(emailInput: unknown, password: unknown): Promise<{ sessionToken: string; userId: string; email: string } | null> {
  const profile = await verifiedProfile(emailInput, password);
  if (!profile) return null;
  if (profile.tenant_id) {
    const r = await createTenantSession(profile as ProfileRow & { tenant_id: string });
    return r ? { sessionToken: r.sessionToken, userId: r.context.userId, email: r.context.email } : null;
  }
  const a = await createAccountSession(profile);
  return a ? { sessionToken: a.sessionToken, userId: a.context.accountId, email: a.context.email } : null;
}
/**
 * Resolve a session token to a tenant-less account, or null. Only a live (not revoked, not expired by database
 * time) session with no tenant, whose profile still has no tenant, resolves; a tenant session never does.
 */
export async function resolveAccountSession(token: unknown): Promise<AccountContext | null> {
  if (typeof token !== "string" || token.length === 0 || token.length > 256) return null;
  const hash = hashSessionToken(token);
  const userId = await withLocalSetting("app.session_token_hash", hash, async (c) => {
    const r = await c.query<{ user_id: string; tenant_id: string | null }>("select user_id, tenant_id from sessions where session_token_hash = $1", [hash]);
    return r.rows[0] && r.rows[0].tenant_id === null ? r.rows[0].user_id : null;
  });
  if (!userId) return null;
  return withAccountSession(userId, async (c) => {
    const r = await c.query<{ id: string; user_id: string; email: string }>(
      `select s.id, s.user_id, p.email
         from sessions s join profiles p on p.user_id = s.user_id
        where s.session_token_hash = $1 and s.tenant_id is null and s.revoked_at is null
          and s.expires_at > now() and p.tenant_id is null and p.role = 'owner'`,
      [hash],
    );
    const row = r.rows[0];
    return row ? { sessionId: row.id, accountId: row.user_id, email: row.email } : null;
  });
}
/**
 * Resolve a session token to the caller's identity, or null. The tenant is read from the
 * session row (via the token-lookup policy), then everything else is re-read inside that
 * tenant's session. Refused when the token is unknown, revoked, or expired (database time),
 * or when the tenant is no longer active (design §2.9: a live session grants nothing once
 * the tenant is deactivated).
 */
export async function resolveSession(token: unknown): Promise<AuthContext | null> {
  if (typeof token !== "string" || token.length === 0 || token.length > 256) return null;
  const hash = hashSessionToken(token);

  const tenantId = await withLocalSetting("app.session_token_hash", hash, async (c) => {
    const r = await c.query<{ tenant_id: string }>(
      "select tenant_id from sessions where session_token_hash = $1",
      [hash],
    );
    return r.rows[0]?.tenant_id ?? null;
  });
  if (!tenantId) return null;

  return withTenantSession(tenantId, async (c) => {
    const r = await c.query<{ id: string; user_id: string; tenant_id: string; role: ProfileRole; email: string }>(
      `select s.id, s.user_id, s.tenant_id, p.role, p.email
         from sessions s
         join profiles p on p.tenant_id = s.tenant_id and p.user_id = s.user_id
         join tenants t on t.id = s.tenant_id
        where s.session_token_hash = $1
          and s.revoked_at is null
          and s.expires_at > now()
          and t.status = 'active'`,
      [hash],
    );
    const row = r.rows[0];
    return row
      ? { sessionId: row.id, userId: row.user_id, tenantId: row.tenant_id, role: row.role, email: row.email }
      : null;
  });
}

/** Revoke one session by token. Idempotent; unknown tokens are ignored. */
export async function revokeSession(token: unknown): Promise<void> {
  if (typeof token !== "string" || token.length === 0 || token.length > 256) return;
  const hash = hashSessionToken(token);
  const found = await withLocalSetting("app.session_token_hash", hash, async (c) => {
    const r = await c.query<{ tenant_id: string | null; user_id: string }>("select tenant_id, user_id from sessions where session_token_hash = $1", [hash]);
    return r.rows[0] ?? null;
  });
  if (!found) return;
  const revoke = (c: PoolClient) => c.query("update sessions set revoked_at = now() where session_token_hash = $1 and revoked_at is null", [hash]);
  if (found.tenant_id) await withTenantSession(found.tenant_id, revoke);
  else await withAccountSession(found.user_id, revoke);
}
/**
 * Resolve the session, then run `work` inside withTenantSession for the tenant the session
 * belongs to. This is the single entry for authenticated data access: callers never pass a tenant.
 */
export async function withAuthenticatedTenant<T>(
  token: unknown,
  work: (client: PoolClient, ctx: AuthContext) => Promise<T>,
): Promise<T> {
  const ctx = await resolveSession(token);
  if (!ctx) throw new AuthenticationError();
  return withTenantSession(ctx.tenantId, (c) => work(c, ctx));
}

export class AuthenticationError extends Error {
  constructor() {
    super("not authenticated");
    this.name = "AuthenticationError";
  }
}
