import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "@/server/packs";
import { withAccount, withTenant } from "@/server/dal";
import { closeAllPools, getPool } from "@/server/db";
import { hashPassword, resolveAccountSession, resolveSession, revokeSession, signInAny, signInWithPassword } from "@/server/auth";
import { submitSetupMessage, tenantIdForAccount } from "@/server/setup";
import { SEED_TENANTS } from "@/server/seed/loader";
import { trackAccount, trackTenant } from "../support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 18.2 (design amendment #32 S1, S8; migration 0015): an account may exist before its tenant. Real database,
// runtime roles with FORCE RLS. Synthetic data only; accounts and tenants are removed by the global teardown.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const run = randomBytes(4).toString("hex");
const password = `pw-${randomBytes(8).toString("hex")}`;
const email = `tenantless-${run}@setup-test.example`;
const account = randomUUID();
const servicesAnswers = ["services", `Studio Akun ${run}`, "Asia/Makassar", "senin-sabtu 09:00-17:00", "Sari", "Facial Dasar", "150000", "60", "selesai"];
/** Operator-side provisioning of a tenant-less owner account (no self-serve signup): service role, bound to the account only. */
async function provisionTenantless(id: string, mail: string) {
  const hash = await hashPassword(password);
  await withAccount(
    id,
    (tx) => tx.query("insert into profiles (user_id, tenant_id, email, password_hash, role) values ($1, null, $2, $3, 'owner')", [id, mail, hash]),
    { role: "service" },
  );
}
beforeAll(async () => {
  trackAccount(account);
  await provisionTenantless(account, email);
});
afterAll(async () => {
  await closeAllPools();
});
describe("a profile with a null tenant_id reads no tenant's data (app role, RLS forced)", () => {
  it("the column is nullable and the migration left the policies in place (RLS enabled and forced on every table involved)", async () => {
    const r = await getPool("app").query<{ is_nullable: string }>(
      "select is_nullable from information_schema.columns where table_name = 'profiles' and column_name = 'tenant_id'",
    );
    expect(r.rows[0].is_nullable).toBe("YES");
    const f = await getPool("app").query<{ relname: string; relrowsecurity: boolean; relforcerowsecurity: boolean }>(
      "select relname, relrowsecurity, relforcerowsecurity from pg_class where relname = any($1::text[])",
      [["tenants", "profiles", "sessions", "playbooks", "settings", "audit_log", "tasks", "threads", "setup_drafts"]],
    );
    expect(f.rows).toHaveLength(9);
    for (const row of f.rows) expect([row.relname, row.relrowsecurity, row.relforcerowsecurity]).toEqual([row.relname, true, true]);
  });
  it("bound to the account alone, every tenant table is empty and only the own profile row is visible", async () => {
    await withAccount(account, async (tx) => {
      for (const table of ["tenants", "playbooks", "settings", "audit_log", "tasks", "threads", "messages", "briefings", "treatments", "products", "variants"]) {
        expect(await tx.query(`select 1 from ${table} limit 1`), table).toEqual([]);
      }
      const profiles = await tx.query<{ user_id: string; tenant_id: string | null }>("select user_id, tenant_id from profiles");
      expect(profiles).toEqual([{ user_id: account, tenant_id: null }]);
      expect(await tx.query("select 1 from sessions where tenant_id is not null")).toEqual([]);
    });
  });
  it("writing into a tenant's table is refused by row-level security", async () => {
    const [denana] = SEED_TENANTS;
    await expect(
      withAccount(account, (tx) => tx.query("insert into settings (tenant_id, assistant_name) values ($1, 'x')", [denana.tenantId])),
    ).rejects.toThrow(/row-level security|permission denied/i);
    await expect(
      withAccount(account, (tx) => tx.query("insert into audit_log (tenant_id, actor, actor_id, type, payload) values ($1, 'owner', 'x', 't', '{}'::jsonb)", [denana.tenantId])),
    ).rejects.toThrow(/row-level security/i);
  });
  it("cannot attach itself to a tenant: the app role has no UPDATE on profiles, and the service role needs the tenant bound too", async () => {
    const [denana] = SEED_TENANTS;
    await expect(withAccount(account, (tx) => tx.query("update profiles set tenant_id = $1 where user_id = $2", [denana.tenantId, account]))).rejects.toThrow(/permission denied/i);
    // Service role, account bound but no tenant bound: the claim policy refuses (its check needs app_tenant_id()).
    await expect(
      withAccount(account, (tx) => tx.query("update profiles set tenant_id = $1 where user_id = $2", [denana.tenantId, account]), { role: "service" }),
    ).rejects.toThrow(/row-level security/i);
    expect(await tenantIdForAccount(account)).toBeNull();
  });
  it("another account's profile and setup draft are invisible", async () => {
    const other = randomUUID();
    trackAccount(other);
    await provisionTenantless(other, `other-${run}@setup-test.example`);
    await submitSetupMessage({ accountId: other, email: `other-${run}@setup-test.example` }, "services");
    await withAccount(account, async (tx) => {
      expect(await tx.query("select 1 from profiles where user_id = $1", [other])).toEqual([]);
      expect(await tx.query("select 1 from setup_drafts where account_id = $1", [other])).toEqual([]);
    });
  });
  it("only an owner may exist without a tenant", async () => {
    const op = randomUUID();
    trackAccount(op);
    await expect(
      withAccount(op, (tx) => tx.query("insert into profiles (user_id, tenant_id, email, password_hash, role) values ($1, null, $2, 'x', 'operator')", [op, `op-${run}@setup-test.example`]), { role: "service" }),
    ).rejects.toThrow(/profiles_tenantless_owner_only|check constraint/i);
  });
});
describe("the migration does not change what existing tenants see or do", () => {
  it.each(SEED_TENANTS.map((t) => [t.key, t.tenantId] as const))("%s: its own profiles and sessions are exactly as before, tenant-less rows are invisible", async (_key, tenantId) => {
    await withTenant({ tenantId, actor: "system", actorId: `test-nullable-${run}` }, async (tx) => {
      const profiles = await tx.query<{ user_id: string; tenant_id: string | null }>("select user_id, tenant_id from profiles");
      expect(profiles.length).toBeGreaterThan(0);
      expect(profiles.every((p) => p.tenant_id === tenantId)).toBe(true);
      expect(profiles.some((p) => p.user_id === account)).toBe(false);
      const sessions = await tx.query<{ tenant_id: string | null }>("select tenant_id from sessions");
      expect(sessions.every((s) => s.tenant_id === tenantId)).toBe(true);
      expect(await tx.query("select 1 from setup_drafts")).toEqual([]);
      const t = await tx.getById<{ status: string }>("tenants", tenantId);
      expect(t.status).toBe("active");
    });
  });
  it("a tenant owner still signs in to a tenant session, never to an account session (fixture tenant)", async () => {
    const tenant = randomUUID();
    const user = randomUUID();
    const mail = `owner-${run}@setup-test.example`;
    trackTenant(tenant);
    const hash = await hashPassword(password);
    await withTenant(
      { tenantId: tenant, actor: "system", actorId: `fixture-${run}` },
      async (tx) => {
        await tx.query("insert into tenants (id, name, type, status) values ($1, 'Fixture Tenant', 'test', 'active')", [tenant]);
        await tx.query("insert into profiles (user_id, tenant_id, email, password_hash, role) values ($1, $2, $3, $4, 'owner')", [user, tenant, mail, hash]);
      },
      "service",
    );
    const r = await signInWithPassword(mail, password);
    expect(r?.context.tenantId).toBe(tenant);
    expect((await resolveSession(r!.sessionToken))?.tenantId).toBe(tenant);
    expect(await resolveAccountSession(r!.sessionToken)).toBeNull();
    const any = await signInAny(mail, password);
    expect(any?.userId).toBe(user);
    expect(await resolveSession(any!.sessionToken)).not.toBeNull();
  });
});
describe("sign-in and the account session (S1)", () => {
  it("a tenant-less account signs in to an account session; the tenant paths refuse it", async () => {
    expect(await signInWithPassword(email, password)).toBeNull();
    expect(await signInAny(email, "wrong-password")).toBeNull();
    const s = await signInAny(email, password);
    expect(s?.userId).toBe(account);
    expect(await resolveSession(s!.sessionToken)).toBeNull();
    expect(await resolveAccountSession(s!.sessionToken)).toMatchObject({ accountId: account, email });
    await revokeSession(s!.sessionToken);
    expect(await resolveAccountSession(s!.sessionToken)).toBeNull();
  });
  it("after the birth the account has its tenant: the old account session is revoked and the next sign-in is a tenant session", async () => {
    const s = await signInAny(email, password);
    expect(await resolveAccountSession(s!.sessionToken)).not.toBeNull();
    const replies = [];
    for (const t of [...servicesAnswers, "ya, aktifkan"]) replies.push((await submitSetupMessage({ accountId: account, email }, t)).reply);
    expect(replies[replies.length - 1].kind).toBe("activated");
    const tenantId = await tenantIdForAccount(account);
    expect(tenantId).not.toBeNull();
    trackTenant(tenantId!);
    expect(await resolveAccountSession(s!.sessionToken)).toBeNull();
    const next = await signInWithPassword(email, password);
    expect(next?.context).toMatchObject({ tenantId, userId: account, role: "owner" });
    // The profile row was attached to the new tenant, and the tenant sees it.
    await withTenant({ tenantId: tenantId!, actor: "owner", actorId: account }, async (tx) => {
      expect(await tx.query("select user_id from profiles")).toEqual([{ user_id: account }]);
    });
  });
});
