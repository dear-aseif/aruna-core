import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { getPack, listPackIds } from "@/server/packs";
import { listExportEntities, validateExportEntity } from "@/server/exports/registry";
import { validatePlaybook } from "@/server/playbook";
import { SEED_TENANTS } from "@/server/seed/loader";
import { retailExportEntities } from "../src/pack";

// Task 12.1: pack registration, application-folder layout, and the shape of the migration.
// These checks need no database. The database behaviour is in retail-schema.test.ts.
const root = process.cwd();
const sql = readFileSync(path.join(root, "db/migrations/0011_retail_pack.sql"), "utf8");
const code = sql.replace(/--.*$/gm, ""); // the migration without its comments

describe("Retail Pack registration", () => {
  it("registers the retail pack next to the services pack", () => {
    expect(listPackIds()).toEqual(["retail", "services"]);
    expect(getPack("retail")?.screens.map((s) => s.id)).toEqual(["catalog", "stock"]);
  });

  it("registers its seven tables for the owner export (six from 12.1, sendable_followups from 12.4), with explicit valid columns", () => {
    const names = retailExportEntities.map((e) => e.table).sort();
    expect(names).toEqual(["goods_receipts", "po_lines", "products", "purchase_orders", "sendable_followups", "suppliers", "variants"]);
    for (const e of retailExportEntities) {
      expect(() => validateExportEntity(e)).not.toThrow();
      expect(e.columns).toContain("tenant_id");
      expect(listExportEntities().some((x) => x.name === e.name && x.owner === "retail")).toBe(true);
    }
  });
});

describe("application folder (Eligibility Gate B1)", () => {
  it("holds the Retail Playbook, and the old location is gone", () => {
    expect(existsSync(path.join(root, "apps/toko-seragam-retail/playbook.json"))).toBe(true);
    expect(existsSync(path.join(root, "playbooks/toko-seragam.json"))).toBe(false);
    expect(SEED_TENANTS.find((t) => t.key === "toko-seragam")?.playbookFile).toBe("apps/toko-seragam-retail/playbook.json");
  });

  it("the moved Playbook still validates against the retail fragment", () => {
    const r = validatePlaybook(JSON.parse(readFileSync(path.join(root, "apps/toko-seragam-retail/playbook.json"), "utf8")));
    expect(r.ok).toBe(true);
  });

  it("the folder README no longer says scaffold and names the entities", () => {
    const readme = readFileSync(path.join(root, "apps/toko-seragam-retail/README.md"), "utf8");
    expect(readme).not.toMatch(/Scaffold only/);
    expect(readme).toMatch(/apps\/toko-seragam-retail\/playbook\.json/);
    expect(readme).toMatch(/goods_receipts/);
  });
});

describe("migration 0011 shape (founder decisions)", () => {
  const tables = ["products", "variants", "suppliers", "purchase_orders", "po_lines", "goods_receipts"];

  it("creates exactly the six retail tables, each tenant-scoped with RLS", () => {
    expect([...code.matchAll(/create table (\w+)/g)].map((m) => m[1]).sort()).toEqual([...tables].sort());
    for (const t of tables) {
      expect(code, t).toMatch(new RegExp(`select aruna_enable_tenant_rls\\('${t}'\\)`));
      expect(code, t).toMatch(new RegExp(`select aruna_enable_deactivation_guard\\('${t}'\\)`));
    }
    expect([...code.matchAll(/tenant_id\s+uuid not null references tenants/g)]).toHaveLength(tables.length);
  });

  it("colour is a column on variants, not a table", () => {
    expect(code).toMatch(/create table variants \([^;]*\bcolour\s+text/);
    expect(code).not.toMatch(/create table \w*colou?r/i);
  });

  it("has no price column (prices stay in the Playbook)", () => {
    expect(code).not.toMatch(/\b(price|unit_price|cost|amount)\w*\s+(integer|numeric|bigint|decimal|text)/i);
  });

  it("does not implement the 7-day stale PO rule (that is 12.3)", () => {
    expect(code).not.toMatch(/stale|interval\s+'7|7 days/i);
  });

  it("references other tables only through composite (tenant_id, id) foreign keys", () => {
    const refs = [...code.matchAll(/references (\w+)\s*\(([^)]*)\)/g)].filter((m) => m[1] !== "tenants");
    expect(refs.length).toBeGreaterThan(0);
    for (const m of refs) expect(m[2].replace(/\s/g, ""), m[0]).toBe("tenant_id,id");
  });

  it("goods_receipts is immutable: no UPDATE grant", () => {
    expect(code).toMatch(/grant select, insert on goods_receipts/);
    expect(code).not.toMatch(/grant [^;]*update[^;]*goods_receipts/);
  });
});
