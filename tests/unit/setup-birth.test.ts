import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, describe, expect, it, vi } from "vitest";
import "@/server/packs";
import { withTenant } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { PLAYBOOK_ACTIVATED } from "@/server/playbook";
import { submitSetupMessage, tenantIdForAccount, type SetupOwner, type SetupReply } from "@/server/setup";
import { trackTenant } from "../support/ledger";

try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}

// Task 18.1 (design amendment #32, S5, S6, S8, S9): the server-backed birth, against the real database.
// Written BEFORE the implementation (18.2/18.3): fails by design until then (the stub throws).
// Synthetic data only. The account is a fresh random id per test; whatever tenant the flow births is
// tracked for the global teardown.
vi.setConfig({ testTimeout: 120_000, hookTimeout: 120_000 });
const run = randomBytes(4).toString("hex");

const owner = (): SetupOwner => ({ accountId: randomUUID(), email: `owner-${randomBytes(4).toString("hex")}@setup-test.example` });
const servicesAnswers = (name: string) => ["services", name, "Asia/Makassar", "senin-sabtu 09:00-17:00", "Sari", "Facial Dasar", "150000", "60", "Totok Wajah", "100000", "45", "selesai"];
const retailAnswers = (name: string) => ["retail", name, "Asia/Makassar", "senin-sabtu 08:00-16:00", "Aruna", "5", "Kemeja Putih", "KP-S, S, Putih", "65000", "selesai"];

async function send(o: SetupOwner, texts: readonly string[]): Promise<SetupReply[]> {
  const out: SetupReply[] = [];
  for (const t of texts) out.push((await submitSetupMessage(o, t)).reply);
  return out;
}
async function tracked(o: SetupOwner): Promise<string | null> {
  const id = await tenantIdForAccount(o.accountId);
  if (id) trackTenant(id);
  return id;
}

describe("tenant born from chat (database)", () => {
  afterAll(async () => {
    await closeAllPools();
  });

  it("without explicit approval no tenant is created, whatever else is said", async () => {
    const o = owner();
    const replies = await send(o, [...servicesAnswers(`Studio Tanpa Setuju ${run}`), "ok deh", "mungkin", "tidak"]);
    expect(replies.some((r) => r.kind === "summary")).toBe(true);
    expect(replies.some((r) => r.kind === "activated")).toBe(false);
    expect(await tracked(o)).toBeNull();
  });

  it("the draft is stored: a second session resumes at the summary and still has no tenant", async () => {
    const o = owner();
    await send(o, servicesAnswers(`Studio Lanjut ${run}`));
    const again = await submitSetupMessage(o, "ubah jam");
    expect(again.reply).toEqual({ kind: "question", questionId: "hours" });
    expect(await tracked(o)).toBeNull();
  });

  it("'ya, aktifkan' births the tenant and seeds exactly what the draft says (Services)", async () => {
    const o = owner();
    const name = `Studio Lahir ${run}`;
    const replies = await send(o, [...servicesAnswers(name), "ya, aktifkan"]);
    const done = replies[replies.length - 1];
    expect(done.kind).toBe("activated");
    const tenantId = await tracked(o);
    expect(tenantId).not.toBeNull();
    if (done.kind === "activated") expect(done.tenantId).toBe(tenantId);
    await withTenant({ tenantId: tenantId!, actor: "owner", actorId: o.accountId }, async (tx) => {
      const t = await tx.getById<{ name: string; status: string; active_pack: string; timezone: string }>("tenants", tenantId!);
      expect(t).toMatchObject({ name, status: "active", active_pack: "services", timezone: "Asia/Makassar" });
      const treatments = await tx.query<{ name: string; price: number; duration_minutes: number }>("select name, price, duration_minutes from treatments order by name");
      expect(treatments).toEqual([
        { name: "Facial Dasar", price: 150000, duration_minutes: 60 },
        { name: "Totok Wajah", price: 100000, duration_minutes: 45 },
      ]);
      expect((await tx.getById<{ assistant_name: string }>("settings", tenantId!, "tenant_id")).assistant_name).toBe("Sari");
      expect(await tx.query("select 1 from threads")).not.toHaveLength(0); // the Maestro thread
      expect(await tx.query("select 1 from playbooks where active")).toHaveLength(1);
    });
  });

  it("activation seeds exactly what the draft says (Retail)", async () => {
    const o = owner();
    const replies = await send(o, [...retailAnswers(`Toko Lahir ${run}`), "ya, aktifkan"]);
    expect(replies[replies.length - 1].kind).toBe("activated");
    const tenantId = await tracked(o);
    await withTenant({ tenantId: tenantId!, actor: "owner", actorId: o.accountId }, async (tx) => {
      const variants = await tx.query<{ sku: string; size_label: string; colour: string }>("select sku, size_label, colour from variants order by sku");
      expect(variants).toEqual([{ sku: "KP-S", size_label: "S", colour: "Putih" }]);
      expect(await tx.query<{ name: string }>("select name from products")).toEqual([{ name: "Kemeja Putih" }]);
    });
  });

  it("audits draft, approval and activation with the owner as actor", async () => {
    const o = owner();
    await send(o, [...servicesAnswers(`Studio Audit ${run}`), "ya, aktifkan"]);
    const tenantId = await tracked(o);
    await withTenant({ tenantId: tenantId!, actor: "owner", actorId: o.accountId }, async (tx) => {
      const rows = await tx.query<{ type: string; actor: string; actor_id: string }>("select type, actor, actor_id from audit_log order by created_at, id");
      const types = rows.map((r) => r.type);
      expect(types).toEqual(expect.arrayContaining(["setup.draft_assembled", "setup.approved", PLAYBOOK_ACTIVATED]));
      for (const t of ["setup.draft_assembled", "setup.approved", PLAYBOOK_ACTIVATED]) {
        const row = rows.find((r) => r.type === t)!;
        expect(row.actor).toBe("owner");
        expect(row.actor_id).toBe(o.accountId);
      }
      expect(types.indexOf("setup.approved")).toBeLessThan(types.indexOf(PLAYBOOK_ACTIVATED));
    });
  });

  it("one account, one tenant: a second approval does not create another tenant (S9)", async () => {
    const o = owner();
    await send(o, [...servicesAnswers(`Studio Satu ${run}`), "ya, aktifkan"]);
    const first = await tracked(o);
    const again = await send(o, servicesAnswers(`Studio Dua ${run}`));
    expect(again.some((r) => r.kind === "activated")).toBe(false);
    expect(await tracked(o)).toBe(first);
  });

  it("makes no model call on the birth path (S8)", async () => {
    const o = owner();
    const g = globalThis as { fetch: typeof fetch };
    const spy = vi.spyOn(g, "fetch");
    try {
      await send(o, [...servicesAnswers(`Studio Tanpa Model ${run}`), "ya, aktifkan"]);
      await tracked(o);
      expect(spy).not.toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });
});
