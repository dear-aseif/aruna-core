import { randomBytes, randomUUID } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import path from "node:path";
import { Client } from "pg";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { closeAllPools, withTenantSession } from "@/server/db";
import { parseDbUrl, poolConfigFor, ROLE_ENV } from "@/server/db/config";
import { withTenant, type Caller } from "@/server/dal";
import { trackTenant } from "../../../tests/support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 13.1: the services tables against a real database, under the runtime roles. Synthetic tenants only.
const run = randomBytes(4).toString("hex");
const mk = (): Caller => ({ tenantId: randomUUID(), actor: "owner", actorId: randomUUID() });
const A = mk();
const B = mk();
async function provision(c: Caller, name: string) {
  trackTenant(c.tenantId);
  await withTenantSession(
    c.tenantId,
    async (cl) => void (await cl.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [c.tenantId, `Services ${name} ${run}`])),
    "service",
  );
}
const ids = {} as Record<"treatA" | "treatB" | "bookA", string>;
const T = (h: number, m = 0) => `2031-03-03T${String(h).padStart(2, "0")}:${String(m).padStart(2, "0")}:00Z`;
const book = (c: Caller, o: { treatment: string; from: string; to: string; status?: string; reason?: string | null }) =>
  withTenant(c, (tx) =>
    tx.insert<{ id: string }>("bookings", {
      tenant_id: c.tenantId,
      customer_name: "Pelanggan (synthetic)",
      treatment_id: o.treatment,
      starts_at: o.from,
      ends_at: o.to,
      status: o.status ?? "confirmed",
      reject_reason: o.reason ?? null,
    }),
  );
beforeAll(async () => {
  await provision(A, "A");
  await provision(B, "B");
  ids.treatA = (await withTenant(A, (tx) => tx.insert<{ id: string }>("treatments", { tenant_id: A.tenantId, name: `Facial ${run}`, duration_minutes: 60, price: 150000 }))).id;
  ids.treatB = (await withTenant(B, (tx) => tx.insert<{ id: string }>("treatments", { tenant_id: B.tenantId, name: `Facial ${run}`, duration_minutes: 60, price: 150000 }))).id;
  ids.bookA = (await book(A, { treatment: ids.treatA, from: T(9), to: T(10) })).id;
}, 60_000);
afterAll(async () => {
  await closeAllPools();
});
const rows = (c: Caller, table: string) => withTenant(c, (tx) => tx.query(`select * from ${table}`));
describe("services tables: RLS isolation", () => {
  it("one tenant never sees the other's treatments or bookings", async () => {
    expect((await rows(A, "treatments")).map((r) => r.id)).toEqual([ids.treatA]);
    expect((await rows(B, "treatments")).map((r) => r.id)).toEqual([ids.treatB]);
    expect(await rows(B, "bookings")).toHaveLength(0);
    expect(await rows(A, "bookings")).toHaveLength(1);
  });
  it("refuses a write for another tenant (RLS check) on both tables", async () => {
    await expect(withTenant(B, (tx) => tx.query("insert into treatments (tenant_id, name, duration_minutes, price) values ($1, 'x', 30, 0)", [A.tenantId]))).rejects.toThrow();
    await expect(
      withTenant(B, (tx) =>
        tx.query("insert into bookings (tenant_id, customer_name, treatment_id, starts_at, ends_at) values ($1, 'x', $2, $3, $4)", [A.tenantId, ids.treatA, T(12), T(13)]),
      ),
    ).rejects.toThrow();
  });
  it("cannot update or reference the other tenant's rows (composite foreign key)", async () => {
    expect(await withTenant(B, (tx) => tx.query("update bookings set customer_name = 'hijack' where id = $1 returning id", [ids.bookA]))).toHaveLength(0);
    await expect(book(B, { treatment: ids.treatA, from: T(12), to: T(13) })).rejects.toThrow(/foreign key|violates/i);
  });
  it("grants no DELETE to the runtime role", async () => {
    await expect(withTenant(A, (tx) => tx.query("delete from bookings where id = $1", [ids.bookA]))).rejects.toThrow(/permission denied/i);
  });
});
describe("bookings: overlap exclusion constraint (amendment #9)", () => {
  it("refuses a second overlapping confirmed booking inserted directly at SQL level", async () => {
    await expect(book(A, { treatment: ids.treatA, from: T(9, 30), to: T(10, 30) })).rejects.toThrow(/bookings_no_confirmed_overlap|exclusion/i);
    // fully contained, and fully containing
    await expect(book(A, { treatment: ids.treatA, from: T(9, 15), to: T(9, 45) })).rejects.toThrow(/exclusion/i);
    await expect(book(A, { treatment: ids.treatA, from: T(8), to: T(11) })).rejects.toThrow(/exclusion/i);
  });
  it("accepts back-to-back confirmed bookings (half-open ranges)", async () => {
    await book(A, { treatment: ids.treatA, from: T(10), to: T(11) });
    await book(A, { treatment: ids.treatA, from: T(8), to: T(9) });
  });
  it("only confirmed rows block: requested and rejected rows overlap freely", async () => {
    await book(A, { treatment: ids.treatA, from: T(9, 30), to: T(10, 30), status: "requested" });
    await book(A, { treatment: ids.treatA, from: T(9, 30), to: T(10, 30), status: "rejected", reason: "studio closed (synthetic)" });
  });
  it("is per tenant: another tenant may confirm the same slot", async () => {
    await book(B, { treatment: ids.treatB, from: T(9), to: T(10) });
  });
  it("refuses a racing pair of confirmations: exactly one commits", async () => {
    const results = await Promise.allSettled(
      [0, 1].map(() => book(A, { treatment: ids.treatA, from: T(14), to: T(15) })),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });
  it("a confirmed booking cannot be moved onto another confirmed one by an update", async () => {
    const second = await book(A, { treatment: ids.treatA, from: T(16), to: T(17) });
    await expect(withTenant(A, (tx) => tx.updateById("bookings", second.id, { starts_at: T(9, 30), ends_at: T(10, 30) }))).rejects.toThrow(/exclusion/i);
  });
  it("refuses bad ranges, unknown statuses, and a rejection without a reason", async () => {
    await expect(book(A, { treatment: ids.treatA, from: T(20), to: T(20) })).rejects.toThrow(/check/i);
    await expect(book(A, { treatment: ids.treatA, from: T(20), to: T(21), status: "pending" })).rejects.toThrow(/check/i);
    await expect(book(A, { treatment: ids.treatA, from: T(20), to: T(21), status: "rejected" })).rejects.toThrow(/check/i);
    await expect(book(A, { treatment: ids.treatA, from: T(20), to: T(21), status: "confirmed", reason: "nope" })).rejects.toThrow(/check/i);
  });
  it("refuses a duplicate treatment name in a tenant, case-insensitively", async () => {
    await expect(withTenant(A, (tx) => tx.insert("treatments", { tenant_id: A.tenantId, name: `FACIAL ${run}`, duration_minutes: 30, price: 1 }))).rejects.toThrow(/duplicate|unique/i);
  });
});
describe("deactivation guard", () => {
  it("is installed on every services table", async () => {
    const rowsOut = await withTenantSession(
      A.tenantId,
      async (c) =>
        (await c.query<{ tgrelid: string }>("select tgrelid::regclass::text as tgrelid from pg_trigger where tgname like '%\\_deactivation\\_guard' and not tgisinternal")).rows,
      "service",
    );
    const guarded = rowsOut.map((r) => r.tgrelid);
    expect(guarded).toEqual(expect.arrayContaining(["treatments", "bookings"]));
  });
  it("refuses writes once the tenant is deactivated", async () => {
    const D = mk();
    await provision(D, "D");
    const treat = (await withTenant(D, (tx) => tx.insert<{ id: string }>("treatments", { tenant_id: D.tenantId, name: "Facial D", duration_minutes: 30, price: 1 }))).id;
    await withTenantSession(D.tenantId, (c) => c.query("update tenants set status = 'deactivated' where id = $1", [D.tenantId]), "service");
    await expect(withTenant(D, (tx) => tx.updateById("treatments", treat, { price: 2 }))).rejects.toThrow(/deactivated/i);
    await expect(book(D, { treatment: treat, from: T(9), to: T(10) })).rejects.toThrow(/deactivated/i);
  });
});
describe("migrations apply cleanly from scratch", () => {
  it("applies every migration in order to a brand-new empty database, then drops it", async () => {
    const dir = path.join(process.cwd(), "db", "migrations");
    const files = readdirSync(dir).filter((f) => f.endsWith(".sql")).sort();
    const c = poolConfigFor("migrator");
    const conn = (database: string) => new Client({ host: c.host, port: c.port, user: c.user, password: c.password, database, ssl: c.ssl });
    const dbName = `aruna_scratch_${run}`;
    const admin = conn(c.database ?? "postgres");
    await admin.connect();
    try {
      await admin.query(`create database ${dbName}`);
      const client = conn(dbName);
      await client.connect();
      try {
        for (const [key, role] of [["aruna.app_role", "app"], ["aruna.service_role", "service"]] as const) {
          await client.query("select set_config($1, $2, false)", [key, parseDbUrl(ROLE_ENV[role], process.env[ROLE_ENV[role]]).user]);
        }
        for (const f of files) await client.query(readFileSync(path.join(dir, f), "utf8"));
        const t = await client.query("select table_name from information_schema.tables where table_schema = 'public' and table_name in ('treatments','bookings') order by 1");
        expect(t.rows.map((r) => r.table_name)).toEqual(["bookings", "treatments"]);
        const k = await client.query("select conname from pg_constraint where conname = 'bookings_no_confirmed_overlap'");
        expect(k.rows).toHaveLength(1);
      } finally {
        await client.end();
      }
    } finally {
      await admin.query(`drop database if exists ${dbName}`).catch(() => {});
      await admin.end();
    }
  }, 120_000);
});
