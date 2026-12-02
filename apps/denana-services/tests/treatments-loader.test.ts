import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterAll, describe, expect, it } from "vitest";
import { closeAllPools, withTenantSession } from "@/server/db";
import { withTenant, type Caller } from "@/server/dal";
import { SEED_TENANTS, readPlaybookFile } from "@/server/seed/loader";
import { validatePlaybook } from "@/server/playbook";
import { trackTenant } from "../../../tests/support/ledger";
import type { ServicesCatalog } from "../src/pack";
import { loadTreatments, TREATMENTS_LOADED_AUDIT_TYPE } from "../src/treatments-loader";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 13.1: the treatments loader and the seed from the moved Playbook. Synthetic tenant only.
const run = randomBytes(4).toString("hex");
const file = "apps/denana-services/playbook.json";
const fileCatalog = (): ServicesCatalog => JSON.parse(readFileSync(file, "utf8")).catalog;
const C: Caller = { tenantId: randomUUID(), actor: "system", actorId: `test-loader-${run}` };
const load = (catalog = fileCatalog()) => withTenant(C, (tx) => loadTreatments(tx, catalog), "service");
const treatments = () => withTenant(C, (tx) => tx.query<{ name: string; duration_minutes: number; price: number }>("select name, duration_minutes, price from treatments order by name"), "service");
const audits = () => withTenant(C, (tx) => tx.query("select payload from audit_log where type = $1", [TREATMENTS_LOADED_AUDIT_TYPE]), "service");
afterAll(async () => {
  await closeAllPools();
});
describe("Denana Playbook location and seed", () => {
  it("the Denana seed tenant points at the app-folder Playbook, which validates as services", async () => {
    expect(SEED_TENANTS.find((t) => t.key === "denana")?.playbookFile).toBe(file);
    const r = validatePlaybook(await readPlaybookFile(file));
    expect(r.ok && r.playbook.pack).toBe("services");
  });
});
describe("treatments loader (insert-if-missing)", () => {
  it("loads the Playbook catalog: same count and values as the file, one audit entry", async () => {
    trackTenant(C.tenantId);
    await withTenantSession(C.tenantId, (cl) => cl.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [C.tenantId, `Loader ${run}`]), "service");
    const src = fileCatalog().treatments;
    const r = await load();
    expect(r).toEqual({ treatmentsInserted: src.length, treatmentsExisting: 0 });
    expect(await treatments()).toEqual(
      [...src].sort((a, b) => (a.name < b.name ? -1 : 1)).map((t) => ({ name: t.name, duration_minutes: t.durationMinutes, price: t.price })),
    );
    expect(await audits()).toHaveLength(1);
  });
  it("a re-run inserts nothing and writes no audit entry", async () => {
    const before = await treatments();
    expect(await load()).toEqual({ treatmentsInserted: 0, treatmentsExisting: before.length });
    expect(await treatments()).toEqual(before);
    expect(await audits()).toHaveLength(1);
  });
  it("leaves an owner-edited treatment unchanged, matches names case-insensitively, and inserts only what is missing", async () => {
    const first = fileCatalog().treatments[0];
    await withTenant(C, (tx) => tx.query("update treatments set price = 1, duration_minutes = 5 where lower(name) = lower($1)", [first.name]), "service");
    const cat = fileCatalog();
    cat.treatments[0] = { ...first, name: first.name.toUpperCase() };
    cat.treatments.push({ name: `Baru ${run}`, durationMinutes: 30, price: 50000 });
    expect(await load(cat)).toEqual({ treatmentsInserted: 1, treatmentsExisting: cat.treatments.length - 1 });
    const kept = (await treatments()).find((t) => t.name === first.name);
    expect(kept).toMatchObject({ price: 1, duration_minutes: 5 });
    expect(await audits()).toHaveLength(2);
  });
});
