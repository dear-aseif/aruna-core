import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getPack, listPackIds } from "@/server/packs";
import { getSpecialist, listSpecialistsForPack } from "@/server/agents";
import { listExportEntities, validateExportEntity } from "@/server/exports/registry";
import { buildNav } from "@/server/workspace";
import { servicesExportEntities } from "../src/pack";
// Task 13.1: pack registration, application-folder layout and migration shape. No database needed.
const root = process.cwd();
const code = readFileSync(path.join(root, "db/migrations/0013_services_pack.sql"), "utf8").replace(/--.*$/gm, "");
describe("Services Pack registration", () => {
  it("registers exactly one screen, Bookings; Retail keeps Catalog and Stock", () => {
    expect(listPackIds()).toEqual(["retail", "services"]);
    expect(getPack("services")?.screens).toEqual([{ id: "bookings", label: "Bookings" }]);
    expect(buildNav("services").filter((n) => n.kind !== "core").map((n) => n.label)).toEqual(["Bookings"]);
    expect(buildNav("retail").filter((n) => n.kind !== "core").map((n) => n.label)).toEqual(["Catalog", "Stock"]);
  });
  it("registers the Booking specialist for the services pack only", () => {
    expect(getSpecialist("booking")).toMatchObject({ id: "booking", pack: "services", label: "Booking" });
    expect(listSpecialistsForPack("services").map((s) => s.id)).toEqual(["booking"]);
    expect(listSpecialistsForPack("retail").map((s) => s.id)).not.toContain("booking");
  });
  it("registers treatments and bookings for the owner export with explicit valid columns", () => {
    expect(servicesExportEntities.map((e) => e.table).sort()).toEqual(["bookings", "treatments"]);
    for (const e of servicesExportEntities) {
      expect(() => validateExportEntity(e)).not.toThrow();
      expect(e.columns).toContain("tenant_id");
      expect(listExportEntities().some((x) => x.name === e.name && x.owner === "services")).toBe(true);
    }
    const bookings = servicesExportEntities.find((e) => e.name === "bookings")!;
    expect(bookings.columns).toEqual(expect.arrayContaining(["customer_name", "treatment_id", "starts_at", "ends_at", "status", "reject_reason", "task_id"]));
  });
});
describe("application folder (Eligibility Gate B1)", () => {
  it("holds the one Denana Playbook; the old folder is gone", () => {
    expect(existsSync(path.join(root, "apps/denana-services/playbook.json"))).toBe(true);
    expect(existsSync(path.join(root, "playbooks"))).toBe(false);
    expect(existsSync(path.join(root, "src/server/packs/services"))).toBe(false);
  });
  it("the folder README no longer says scaffold and names the entities and the Playbook path", () => {
    const readme = readFileSync(path.join(root, "apps/denana-services/README.md"), "utf8");
    expect(readme).not.toMatch(/Scaffold only/);
    expect(readme).toMatch(/apps\/denana-services\/playbook\.json/);
    expect(readme).toMatch(/bookings/);
  });
});
describe("migration 0013 shape", () => {
  const tables = ["treatments", "bookings"];
  it("creates exactly the two tables, each with RLS, the deactivation guard and a tenant FK", () => {
    expect([...code.matchAll(/create table (\w+)/g)].map((m) => m[1]).sort()).toEqual([...tables].sort());
    for (const t of tables) {
      expect(code, t).toMatch(new RegExp(`select aruna_enable_tenant_rls\\('${t}'\\)`));
      expect(code, t).toMatch(new RegExp(`select aruna_enable_deactivation_guard\\('${t}'\\)`));
    }
    expect([...code.matchAll(/tenant_id\s+uuid not null references tenants/g)]).toHaveLength(tables.length);
  });
  it("references other tables only through composite (tenant_id, id) foreign keys", () => {
    const refs = [...code.matchAll(/references (\w+)\s*\(([^)]*)\)/g)].filter((m) => m[1] !== "tenants");
    expect(refs.length).toBe(2);
    for (const m of refs) expect(m[2].replace(/\s/g, ""), m[0]).toBe("tenant_id,id");
  });
  it("the overlap exclusion covers only confirmed rows over half-open ranges, per tenant", () => {
    expect(code).toMatch(/exclude using gist \(tenant_id with =, tstzrange\(starts_at, ends_at, '\[\)'\) with &&\) where \(status = 'confirmed'\)/);
    expect(code).toMatch(/status in \('requested', 'confirmed', 'rejected'\)/);
  });
});
