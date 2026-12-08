import { Pool, type PoolClient } from "pg";
import { poolConfigFor, type DbRole } from "./config";
import { isDeactivatedWriteError, TenantDeactivatedError } from "./errors";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
// One pool per role, created lazily and cached across dev hot reloads.
const g = globalThis as unknown as { __arunaPools?: Partial<Record<DbRole, Pool>> };

export function getPool(role: DbRole): Pool {
  const pools = (g.__arunaPools ??= {});
  let pool = pools[role];
  if (!pool) {
    pool = new Pool(poolConfigFor(role));
    // An idle-client error must not crash the process.
    pool.on("error", () => {});
    pools[role] = pool;
  }
  return pool;
}

export async function closeAllPools(): Promise<void> {
  const pools = g.__arunaPools ?? {};
  g.__arunaPools = {};
  await Promise.all(Object.values(pools).map((p) => p?.end()));
}

/**
 * Low-level transaction wrapper under the Data Access Layer (src/server/dal). Runs `work` in one
 * transaction after binding the tenant with a bound parameter. `set_config`'s
 * third argument `true` makes it transaction-local, equal to SET LOCAL, so
 * the value cannot leak to another request on a pooled connection.
 * Fails closed: an empty tenant id never opens a transaction.
 * Only the app and service roles may be used; the migrator never runs at runtime.
 */
export async function withTenantSession<T>(
  tenantId: string,
  work: (client: PoolClient) => Promise<T>,
  role: Exclude<DbRole, "migrator"> = "app",
): Promise<T> {
  if (typeof tenantId !== "string" || tenantId.trim() === "") {
    throw new Error("withTenantSession: tenant id is required (failing closed)");
  }
  const client = await getPool(role).connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.tenant_id', $1, true)", [tenantId]);
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (err) {
    try {
      await client.query("rollback");
    } catch {
      /* connection already unusable; original error is what matters */
    }
    // The write guard (migration 0010) refuses writes for a deactivated tenant; surface it as one typed error.
    throw isDeactivatedWriteError(err) ? new TenantDeactivatedError() : err;
  } finally {
    client.release();
  }
}

/**
 * Low-level transaction wrapper for the account-scoped, pre-tenant path (task 18.2). Binds
 * `app.account_id` (and, only when given, `app.tenant_id`) transaction-locally. With the account
 * alone, row-level security exposes the account's own profile row, tenant-less sessions and setup
 * draft, and no tenant data. Both bindings together are used once, to claim a profile for the
 * tenant just born. Fails closed on an empty or malformed account id. Only the DAL calls this.
 */
export async function withAccountSession<T>(
  accountId: string,
  work: (client: PoolClient) => Promise<T>,
  opts: { role?: Exclude<DbRole, "migrator">; tenantId?: string } = {},
): Promise<T> {
  if (typeof accountId !== "string" || !UUID.test(accountId)) {
    throw new Error("withAccountSession: a valid account id is required (failing closed)");
  }
  if (opts.tenantId !== undefined && (typeof opts.tenantId !== "string" || !UUID.test(opts.tenantId))) {
    throw new Error("withAccountSession: tenant id is malformed (failing closed)");
  }
  const client = await getPool(opts.role ?? "app").connect();
  try {
    await client.query("begin");
    await client.query("select set_config('app.account_id', $1, true)", [accountId]);
    if (opts.tenantId) await client.query("select set_config('app.tenant_id', $1, true)", [opts.tenantId]);
    const result = await work(client);
    await client.query("commit");
    return result;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw isDeactivatedWriteError(err) ? new TenantDeactivatedError() : err;
  } finally {
    client.release();
  }
}
/**
 * One short transaction on the app role with a transaction-local setting and no tenant bound.
 * Only for the narrow bootstrap lookups (sign-in profile lookup, session-token lookup); the
 * policies behind these settings expose exactly one row. Lives here so that only src/server/db
 * and the DAL ever touch a pool.
 */
export async function withLocalSetting<T>(
  key: "app.login_email" | "app.session_token_hash",
  value: string,
  work: (c: PoolClient) => Promise<T>,
): Promise<T> {
  const client = await getPool("app").connect();
  try {
    await client.query("begin");
    await client.query("select set_config($1, $2, true)", [key, value]);
    const r = await work(client);
    await client.query("commit");
    return r;
  } catch (err) {
    await client.query("rollback").catch(() => {});
    throw err;
  } finally {
    client.release();
  }
}

/** What the slug lookup returns (task 13.2): enough for the server to decide; the page shows only the business name. */
export interface IntakeTenantRow {
  tenantId: string;
  businessName: string;
  activePack: string | null;
  status: string;
}
/**
 * The public intake's slug lookup (design §2.1 / amendment #19): security-definer function
 * `aruna_intake_lookup`, executable by the app role, returning at most one row for one exact slug
 * (tenant id, business name, active pack, status) and nothing else. Runs on the app role with no
 * tenant bound.
 */
export async function lookupIntakeTenant(slug: string): Promise<IntakeTenantRow | null> {
  const r = await getPool("app").query<{ tenant_id: string; business_name: string; active_pack: string | null; status: string }>(
    "select * from aruna_intake_lookup($1)",
    [slug],
  );
  const row = r.rows[0];
  return row ? { tenantId: row.tenant_id, businessName: row.business_name, activePack: row.active_pack, status: row.status } : null;
}
/**
 * The ids of active tenants, and nothing else: the one cross-tenant read (security-definer
 * function aruna_list_tenant_ids(), executable by the service role only). Used by system
 * routines that then work per tenant inside tenant sessions.
 */
export async function listActiveTenantIds(): Promise<string[]> {
  const r = await getPool("service").query<{ id: string }>("select aruna_list_tenant_ids() as id");
  return r.rows.map((x) => x.id);
}
