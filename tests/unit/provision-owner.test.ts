import { randomBytes } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import { DuplicateAccountError, InvalidEmailError, provisionTenantlessOwner, verifyPassword } from "@/server/auth";
import { withAccount } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { trackAccount } from "../support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 18.3 (scope B): operator provisioning of a tenant-less owner account, against the real database
// (service role). Synthetic data only; the accounts are removed by the global teardown.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const run = randomBytes(4).toString("hex");
afterAll(async () => {
  await closeAllPools();
});
describe("provisionTenantlessOwner", () => {
  it("creates a tenant-less owner profile whose stored hash verifies (argon2id)", async () => {
    const r = await provisionTenantlessOwner(`  Pemohon-${run}@Provision-Test.example `);
    trackAccount(r.accountId);
    expect(r.email).toBe(`pemohon-${run}@provision-test.example`);
    expect(r.password.length).toBeGreaterThanOrEqual(24);
    const row = await withAccount(r.accountId, (tx) => tx.maybeOne<{ tenant_id: string | null; email: string; role: string; password_hash: string }>("select tenant_id, email, role, password_hash from profiles where user_id = $1", [r.accountId]), {
      role: "service",
    });
    expect(row).toMatchObject({ tenant_id: null, email: r.email, role: "owner" });
    expect(row!.password_hash.startsWith("$argon2id$")).toBe(true);
    expect(await verifyPassword(row!.password_hash, r.password)).toBe(true);
    expect(await verifyPassword(row!.password_hash, `${r.password}x`)).toBe(false);
  });
  it("refuses a duplicate email, whatever its casing, and changes nothing", async () => {
    const email = `dobel-${run}@provision-test.example`;
    const first = await provisionTenantlessOwner(email);
    trackAccount(first.accountId);
    const before = await withAccount(first.accountId, (tx) => tx.maybeOne<{ password_hash: string }>("select password_hash from profiles where user_id = $1", [first.accountId]), { role: "service" });
    await expect(provisionTenantlessOwner(email)).rejects.toBeInstanceOf(DuplicateAccountError);
    await expect(provisionTenantlessOwner(email.toUpperCase())).rejects.toBeInstanceOf(DuplicateAccountError);
    const after = await withAccount(first.accountId, (tx) => tx.maybeOne<{ password_hash: string }>("select password_hash from profiles where user_id = $1", [first.accountId]), { role: "service" });
    expect(after).toEqual(before);
  });
  it("refuses an email that is not an address", async () => {
    for (const bad of ["", "tanpa-at", "a@b", "dua orang@x.example"]) await expect(provisionTenantlessOwner(bad)).rejects.toBeInstanceOf(InvalidEmailError);
  });
  it("generates a different password each time", async () => {
    const a = await provisionTenantlessOwner(`beda1-${run}@provision-test.example`);
    const b = await provisionTenantlessOwner(`beda2-${run}@provision-test.example`);
    trackAccount(a.accountId);
    trackAccount(b.accountId);
    expect(a.password).not.toBe(b.password);
  });
  it("the password appears in nothing persisted and in no console output", async () => {
    const spies = (["log", "info", "warn", "error", "debug"] as const).map((m) => vi.spyOn(console, m));
    const out = vi.spyOn(process.stdout, "write");
    const err = vi.spyOn(process.stderr, "write");
    let r;
    try {
      r = await provisionTenantlessOwner(`sunyi-${run}@provision-test.example`);
      trackAccount(r.accountId);
      for (const s of spies) expect(s).not.toHaveBeenCalled();
      const written = [...out.mock.calls, ...err.mock.calls].map((c) => String(c[0])).join("");
      expect(written).not.toContain(r.password);
    } finally {
      for (const s of [...spies, out, err]) s.mockRestore();
    }
    const stored = await withAccount(
      r.accountId,
      async (tx) => ({
        profile: await tx.query("select * from profiles where user_id = $1", [r.accountId]),
        drafts: await tx.query("select * from setup_drafts where account_id = $1", [r.accountId]),
        sessions: await tx.query("select * from sessions where user_id = $1", [r.accountId]),
        audit: await tx.query("select * from audit_log where actor_id = $1", [r.accountId]),
      }),
      { role: "service" },
    );
    expect(JSON.stringify(stored)).not.toContain(r.password);
    expect(JSON.stringify(stored)).toContain("$argon2id$"); // only the hash is stored
  });
});
