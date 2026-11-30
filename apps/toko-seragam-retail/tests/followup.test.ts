import { randomBytes } from "node:crypto";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { getAgentExecutor } from "@/server/runtime/executors";
import "@/server/packs"; // the composition point registers the Retail follow-up flow
import { getSpecialist, listSpecialistsForPack } from "@/server/agents";
import { approveTask, getActionHandler, rejectTask } from "@/server/approvals";
import { signInWithPassword } from "@/server/auth";
import { getTaskHistory } from "@/server/audit";
import { loadChat, sendChatMessage } from "@/server/chat";
import { specialistForCommand } from "@/server/chat/routing";
import { checkTask, getCheckerPack } from "@/server/checker";
import { withTenant, type Caller, type TenantTx } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { createModelGateway } from "@/server/gateway";
import { ROUTINE_ACTOR_ID } from "@/server/routines";
import { executeTask, submitCommand } from "@/server/runtime";
import { seedTenant } from "@/server/seed/loader";
import { transitionTask, type TaskRow } from "@/server/tasks";
import { createFakeAdapter } from "../../../tests/support/fake-adapter";
import { trackTenant } from "../../../tests/support/ledger";
import { FOLLOWUP_ACTION_TYPE, FOLLOWUP_SENDABLE_AUDIT_TYPE, STOCK_KEYWORDS, followUpRules, prepareFollowUp, renderFollowUp } from "../src/followup";
import { flagLowStock } from "../src/stock-routine";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 12.4: supplier follow-up flow. Real database, synthetic tenant, fake provider adapter (review only:
// the draft itself never comes from a model).
const run = randomBytes(4).toString("hex");
const TENANT = crypto.randomUUID();
const owner: Caller = { tenantId: TENANT, actor: "owner", actorId: `owner-12-4-${run}` };
const routine: Caller = { tenantId: TENANT, actor: "system", actorId: ROUTINE_ACTOR_ID };
const inTenant = <T>(work: (tx: TenantTx) => Promise<T>) => withTenant(routine, work, "service");
const OK = { kind: "success", text: JSON.stringify({ verdict: "ok", issues: [] }) } as const;
const email = `followup-${run}@toko-seragam.example`;
let password = "";
const template = (supplier: string, ref: string, item: string, qty: number) =>
  `Halo ${supplier}, kami menindaklanjuti pesanan ${ref}: ${item} sebanyak ${qty}. Mohon konfirmasi jadwal pengiriman. Terima kasih.`;
async function addPo(reference: string, supplierName: string, sku: string, ordered: number, received = 0, status = "ordered") {
  return inTenant(async (tx) => {
    const supplier =
      (await tx.query<{ id: string }>("select id from suppliers where name = $1", [supplierName]))[0] ?? (await tx.insert<{ id: string }>("suppliers", { name: supplierName }));
    const po = await tx.insert<{ id: string }>("purchase_orders", { supplier_id: supplier.id, reference, status });
    const v = (await tx.query<{ id: string }>("select id from variants where sku = $1", [sku]))[0];
    const line = await tx.insert<{ id: string }>("po_lines", { po_id: po.id, variant_id: v.id, qty_ordered: ordered, qty_received: received });
    return { poId: po.id, lineId: line.id };
  });
}
const flaggedTask = (sku: string) =>
  inTenant(async (tx) => (await tx.query<TaskRow>("select * from tasks where payload->>'kind' = 'retail.low_stock' and payload->>'sku' = $1", [sku]))[0]);
const task = (id: string) => inTenant((tx) => tx.getById<TaskRow>("tasks", id));
const sendable = (taskId: string) => inTenant((tx) => tx.query<Record<string, unknown>>("select * from sendable_followups where task_id = $1", [taskId]));
const gw = (...b: Parameters<typeof createFakeAdapter>) => {
  const fake = createFakeAdapter(...b);
  return { fake, gateway: createModelGateway(fake) };
};
beforeAll(async () => {
  trackTenant(TENANT);
  const r = await seedTenant({
    key: "toko-seragam",
    tenantId: TENANT,
    playbookFile: "apps/toko-seragam-retail/playbook.json",
    inventoryFile: "apps/toko-seragam-retail/inventory.json",
    ownerEmail: email,
    pack: "retail",
  });
  password = r.credential!.password;
  await inTenant((tx) => flagLowStock(tx)); // one Queued Stock Task per low-stock variant
}, 90_000);
afterAll(async () => {
  await closeAllPools();
});
describe("registration (items ii, iv, vi)", () => {
  it("registers the Stock executor, the specialist with its keywords, the gated handler and the retail rules", () => {
    expect(getAgentExecutor("stock")?.prepare).toBeTypeOf("function");
    expect(getSpecialist("stock")).toMatchObject({ pack: "retail", label: "Stock" });
    expect(listSpecialistsForPack("retail").map((s) => s.id)).toContain("stock");
    const handler = getActionHandler(FOLLOWUP_ACTION_TYPE)!;
    expect(handler.gated).toBe(true);
    expect(handler.execute).toBeTypeOf("function");
    expect(handler.payment).toBeUndefined(); // no Retail action in this slice touches payment state
    expect(getCheckerPack("retail")!.rules.map((r) => r.id)).toEqual(followUpRules.map((r) => r.id));
    expect(followUpRules.map((r) => r.id)).toEqual(["retail.followup.required", "retail.followup.fidelity", "retail.followup.quantity", "retail.followup.message"]);
  });
  it("src/ has no group-9 e2e scaffolding left", () => {
    expect(existsSync("src/server/approvals/e2e-handlers.ts")).toBe(false);
    const hits: string[] = [];
    const walk = (dir: string) => {
      for (const f of readdirSync(dir)) {
        const p = path.join(dir, f);
        if (statSync(p).isDirectory()) walk(p);
        else if (/\.(ts|tsx)$/.test(f) && /e2e\.board|e2e-board|e2e-handlers|setReviseCheckOverride|E2E_CHECK_PACK/.test(readFileSync(p, "utf8"))) hits.push(p);
      }
    };
    walk("src");
    expect(hits).toEqual([]);
  });
});
describe("draft from records", () => {
  it("a flagged item with a PO: the draft equals the source records field for field, and no model wrote it", async () => {
    const { lineId } = await addPo(`PO-A-${run}`, "Pemasok Contoh A", "KSD-PTH-L", 24);
    const flagged = await flaggedTask("KSD-PTH-L");
    const { fake, gateway } = gw(OK);
    const r = await executeTask(TENANT, gateway, flagged.id, { packId: "retail" });
    expect(r).toMatchObject({ status: "pending_approval", draftAttached: true });
    // the only model call is the wording review of the finished draft
    expect(fake.calls).toHaveLength(1);
    expect(JSON.stringify(fake.calls[0].system)).toMatch(/review a draft/);
    const t = await task(flagged.id);
    const rec = (
      await inTenant((tx) =>
        tx.query<{ supplier: string; reference: string; sku: string; product: string; size: string; qty: number }>(
          `select s.name as supplier, po.reference, v.sku, p.name as product, v.size_label as size, l.qty_ordered as qty
             from po_lines l join purchase_orders po on po.id = l.po_id join suppliers s on s.id = po.supplier_id
             join variants v on v.id = l.variant_id join products p on p.id = v.product_id where l.id = $1`,
          [lineId],
        ),
      )
    )[0];
    const item = `${rec.product} ${rec.size} (${rec.sku})`;
    expect(t.payload).toMatchObject({
      kind: "retail.low_stock", // the flagged origin is kept
      action_type: FOLLOWUP_ACTION_TYPE,
      source: { po_line_id: lineId },
      fields: { supplier: rec.supplier, po_reference: rec.reference, item, quantity: rec.qty, message: template(rec.supplier, rec.reference, item, rec.qty) },
    });
    expect(rec).toMatchObject({ supplier: "Pemasok Contoh A", reference: `PO-A-${run}`, qty: 24 });
    expect(t.payload.fields).toEqual({ supplier: "Pemasok Contoh A", po_reference: `PO-A-${run}`, item: "Kemeja SD Putih L (KSD-PTH-L)", quantity: 24, message: template("Pemasok Contoh A", `PO-A-${run}`, "Kemeja SD Putih L (KSD-PTH-L)", 24) });
    expect(t.status).toBe("pending_approval");
    expect(await sendable(flagged.id)).toHaveLength(0); // checked and awaiting approval: not sendable yet
  });
  it("a flagged item without a PO yields an owner prompt and NO draft; nothing is invented", async () => {
    const flagged = await flaggedTask("CSD-MRH-L");
    const { fake, gateway } = gw(OK);
    const r = await executeTask(TENANT, gateway, flagged.id, { packId: "retail" });
    expect(r.draftAttached).toBe(false);
    expect(r.needsInput).toMatch(/no purchase order/i);
    expect(r.needsInput).toMatch(/CSD-MRH-L/);
    expect(r.needsInput).toMatch(/not .*make up|will not make up/i);
    const t = await task(flagged.id);
    expect(t.status).toBe("working");
    expect(t.anomaly).toBe(r.needsInput);
    expect(t.payload).not.toHaveProperty("fields");
    expect(t.payload).not.toHaveProperty("action_type");
    expect(t.payload_revision).toBe(1);
    expect(fake.calls).toHaveLength(0); // no model call at all
    const h = await inTenant((tx) => getTaskHistory(tx, flagged.id));
    expect(h.some((e) => e.type === "checker.result" || e.type === "task.draft_revised")).toBe(false);
    expect(h.some((e) => e.type === "agent.action" && e.payload.action === "needs_owner_input")).toBe(true);
    expect(await sendable(flagged.id)).toHaveLength(0);
  });
  it.each(["draft", "closed"])("an old, partly received %s PO is not a source: the owner gets the no-PO prompt and NO draft", async (status) => {
    const sku = status === "draft" ? "KSD-PTH-M" : "CSMP-BRU-M"; // not low stock: its own Stock task, so no other test's task is touched
    const v = await inTenant(async (tx) => (await tx.query<{ id: string }>("select id from variants where sku = $1", [sku]))[0]);
    const flagged = await inTenant((tx) =>
      tx.insert<TaskRow>("tasks", { title: `No-PO case ${status}`, origin: "routine", agent: "stock", created_by: ROUTINE_ACTOR_ID, payload: JSON.stringify({ kind: "retail.low_stock", variant_id: v.id, sku }) }),
    );
    await addPo(`PO-${status.toUpperCase()}-${run}`, "Pemasok Contoh E", sku, 10, 4, status);
    await inTenant((tx) => tx.query("update purchase_orders set created_at = now() - interval '30 days' where reference = $1", [`PO-${status.toUpperCase()}-${run}`]));
    const { fake, gateway } = gw(OK);
    const r = await executeTask(TENANT, gateway, flagged.id, { packId: "retail" });
    expect(r.draftAttached).toBe(false);
    expect(r.needsInput).toMatch(/no purchase order/i);
    const t = await task(flagged.id);
    expect(t.status).toBe("working");
    expect(t.payload).not.toHaveProperty("fields");
    expect(fake.calls).toHaveLength(0);
    expect(await sendable(flagged.id)).toHaveLength(0);
  });
  it("an Indonesian-language tenant gets the prompt in Indonesian", async () => {
    await inTenant((tx) => tx.query("update settings set ui_language = 'id' where tenant_id = $1", [TENANT]));
    const flagged = await flaggedTask("KSMP-PTH-XL");
    const out = await inTenant((tx) => prepareFollowUp({ tx, task: flagged, command: "tindak lanjut" }));
    await inTenant((tx) => tx.query("update settings set ui_language = 'en' where tenant_id = $1", [TENANT]));
    expect(out).toMatchObject({ kind: "needs_input" });
    expect((out as { message: string }).message).toMatch(/Tidak ada pesanan pembelian/);
  });
  it("several candidate lines: the owner is asked to choose; naming the PO resolves it on the same task", async () => {
    await addPo(`PO-B1-${run}`, "Pemasok Contoh B", "RSMA-ABU-L", 10);
    await addPo(`PO-B2-${run}`, "Pemasok Contoh C", "RSMA-ABU-L", 6);
    const flagged = await flaggedTask("RSMA-ABU-L");
    const first = await executeTask(TENANT, gw(OK).gateway, flagged.id, { packId: "retail" });
    expect(first.needsInput).toContain(`PO-B1-${run}`);
    expect(first.needsInput).toContain(`PO-B2-${run}`);
    expect((await task(flagged.id)).status).toBe("working");
    const chat = await loadChat((await signInWithPassword(email, password))!.sessionToken);
    const stockThread = chat.threads.find((t) => t.agent === "stock")!;
    const { fake, gateway } = gw(OK);
    const second = await submitCommand(owner, gateway, { threadId: stockThread.id, body: `Use ${`PO-B2-${run}`}`, taskId: flagged.id }, { packId: "retail" });
    expect(second.execution).toMatchObject({ status: "pending_approval", draftAttached: true });
    expect((await task(flagged.id)).payload).toMatchObject({ fields: { supplier: "Pemasok Contoh C", po_reference: `PO-B2-${run}`, quantity: 6 } });
    expect(fake.calls).toHaveLength(1); // review only
  });
  it("renderFollowUp refuses a placeholder it cannot fill", () => {
    expect(() => renderFollowUp("Halo {supplier}, {warehouse}", { supplier: "A", poReference: "P", item: "i", quantity: 1 })).toThrow(/warehouse/);
    expect(() => renderFollowUp("Halo {supplier}", { supplier: " ", poReference: "P", item: "i", quantity: 1 })).toThrow(/supplier/);
    expect(() => renderFollowUp(undefined, { supplier: "A", poReference: "P", item: "i", quantity: 1 })).toThrow(/template/);
  });
});
describe("the Checker blocks a draft that disagrees with the records", () => {
  async function inReview(sku: string, tamper: (fields: Record<string, unknown>) => void) {
    await addPo(`PO-C-${sku}-${run}`, "Pemasok Contoh D", sku, 18);
    return inTenant(async (tx) => {
      const v = (await tx.query<{ id: string }>("select id from variants where sku = $1", [sku]))[0];
      const row = await tx.insert<TaskRow>("tasks", {
        title: `Checker case ${sku}`,
        origin: "routine",
        agent: "stock",
        created_by: ROUTINE_ACTOR_ID,
        payload: JSON.stringify({ kind: "retail.low_stock", variant_id: v.id, sku }),
      });
      const prepared = await prepareFollowUp({ tx, task: row, command: "follow up" });
      if (prepared.kind !== "draft") throw new Error("expected a draft");
      tamper(prepared.payload.fields as Record<string, unknown>);
      await tx.query("update tasks set payload = $2::jsonb where id = $1", [row.id, JSON.stringify(prepared.payload)]);
      await transitionTask(tx, row.id, "working");
      await transitionTask(tx, row.id, "in_review");
      return row.id;
    });
  }
  it("a quantity that disagrees with the PO line's qty_ordered goes back to Working with the exact anomaly", async () => {
    const id = await inReview("CSMP-BRU-XL", (f) => {
      f.quantity = 25; // the PO line says 18; the message still says 18, so the quantity rule is what blocks it
    });
    const out = await inTenant((tx) => checkTask(tx, id, { packId: "retail" }));
    expect(out).toMatchObject({ passed: false, route: "working" });
    expect(out.anomalies.some((a) => a.rule === "retail.followup.quantity" && a.field === "quantity" && /25/.test(a.message) && /18/.test(a.message))).toBe(true);
    expect((await task(id)).anomaly).toMatch(/quantity/);
  });
  it("a wrong supplier name or PO reference is blocked too, and a matching draft passes", async () => {
    const bad = await inReview("KSD-PTH-M", (f) => {
      f.supplier = "Pemasok Karangan";
      f.po_reference = "PO-9999";
    });
    const out = await inTenant((tx) => checkTask(tx, bad, { packId: "retail" }));
    expect(out.passed).toBe(false);
    expect(out.anomalies.filter((a) => a.rule === "retail.followup.fidelity").map((a) => a.field).sort()).toEqual(["po_reference", "supplier"]);
    const good = await inReview("CSD-MRH-M", () => {});
    expect(await inTenant((tx) => checkTask(tx, good, { packId: "retail" }))).toMatchObject({ passed: true, route: "pending_approval" });
  });
});
describe("approval marks sendable, atomically; rejection leaves nothing sendable", () => {
  it("approving marks exactly that draft sendable inside the approval transaction", async () => {
    const flagged = await flaggedTask("KSD-PTH-L");
    const t = await task(flagged.id);
    expect(t.status).toBe("pending_approval");
    const r = await approveTask(owner, t.id, t.payload_revision);
    expect(r).toMatchObject({ decision: "approved", executed: true });
    const rows = await sendable(t.id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ task_id: t.id, revision: t.payload_revision, message: (t.payload.fields as Record<string, unknown>).message, approved_by: owner.actorId });
    expect(rows[0].fields).toEqual(t.payload.fields);
    expect(await inTenant((tx) => tx.query("select id from sendable_followups"))).toHaveLength(1); // no other draft was marked
    expect((await task(t.id)).status).toBe("done");
    // one transaction: the sendable row, its audit entry, the Done transition and the decision share the database transaction time
    const times = await inTenant((tx) =>
      tx.query<{ n: number }>(
        `select count(distinct created_at)::int as n from (
           select created_at from sendable_followups where task_id = $1
           union all select created_at from audit_log where task_id = $1 and type in ($2, 'approval.decision')
           union all select created_at from audit_log where task_id = $1 and type = 'task.transition' and payload->>'to' = 'done') x`,
        [t.id, FOLLOWUP_SENDABLE_AUDIT_TYPE],
      ),
    );
    expect(times[0].n).toBe(1);
    const h = await inTenant((tx) => getTaskHistory(tx, t.id));
    expect(h.filter((e) => e.type === FOLLOWUP_SENDABLE_AUDIT_TYPE)).toHaveLength(1);
    expect(h.find((e) => e.type === FOLLOWUP_SENDABLE_AUDIT_TYPE)!.payload).toMatchObject({ sent: false, po_reference: `PO-A-${run}`, quantity: 24 });
    // a second approval executes nothing and creates no second row
    expect(await approveTask(owner, t.id, t.payload_revision)).toMatchObject({ executed: false });
    expect(await sendable(t.id)).toHaveLength(1);
  });
  it("if the records changed after the check, approval is refused and nothing is marked or decided", async () => {
    const { lineId } = await addPo(`PO-D-${run}`, "Pemasok Contoh E", "KSMP-PTH-L", 30);
    const flagged = await flaggedTask("KSMP-PTH-L");
    expect((await executeTask(TENANT, gw(OK).gateway, flagged.id, { packId: "retail" })).status).toBe("pending_approval");
    await inTenant((tx) => tx.query("update po_lines set qty_ordered = 31 where id = $1", [lineId]));
    const t = await task(flagged.id);
    await expect(approveTask(owner, t.id, t.payload_revision)).rejects.toThrow(/records changed/);
    expect((await task(t.id)).status).toBe("pending_approval");
    expect(await sendable(t.id)).toHaveLength(0);
    const h = await inTenant((tx) => getTaskHistory(tx, t.id));
    expect(h.some((e) => e.type === "approval.decision" || e.type === FOLLOWUP_SENDABLE_AUDIT_TYPE)).toBe(false);
  });
  it("rejecting leaves nothing sendable", async () => {
    await addPo(`PO-E-${run}`, "Pemasok Contoh F", "CSD-MRH-S", 12);
    const flagged = await flaggedTask("CSD-MRH-S");
    expect((await executeTask(TENANT, gw(OK).gateway, flagged.id, { packId: "retail" })).status).toBe("pending_approval");
    const r = await rejectTask(owner, flagged.id, "not now");
    expect(r).toMatchObject({ decision: "rejected", executed: false });
    expect((await task(flagged.id)).status).toBe("rejected");
    expect(await sendable(flagged.id)).toHaveLength(0);
    const h = await inTenant((tx) => getTaskHistory(tx, flagged.id));
    expect(h.some((e) => e.type === FOLLOWUP_SENDABLE_AUDIT_TYPE)).toBe(false);
  });
  it("the sendable record is immutable and tenant-scoped for the runtime role", async () => {
    const t = await flaggedTask("KSD-PTH-L");
    await expect(withTenant(owner, (tx) => tx.query("update sendable_followups set message = 'x' where task_id = $1", [t.id]))).rejects.toThrow(/permission denied/i);
    await expect(withTenant(owner, (tx) => tx.query("delete from sendable_followups where task_id = $1", [t.id]))).rejects.toThrow(/permission denied/i);
    const other: Caller = { tenantId: crypto.randomUUID(), actor: "agent", actorId: `x-${run}` };
    trackTenant(other.tenantId);
    expect(await withTenant(other, (tx) => tx.query("select id from sendable_followups"))).toHaveLength(0);
  });
});
describe("Maestro routing to the Stock specialist (item vi)", () => {
  it("routes by keyword in the Maestro thread only; everything else stays generic", () => {
    const specialists = [{ id: "stock", keywords: STOCK_KEYWORDS }];
    const pick = (body: string, threadAgent = "maestro") => specialistForCommand({ threadAgent, body, specialists });
    expect(pick("Please follow up the supplier for KSD-PTH-L")).toBe("stock");
    expect(pick("tolong tindak lanjut pemasok seragam")).toBe("stock");
    expect(pick("Cek STOK kemeja")).toBe("stock");
    expect(pick("Draft a thank-you note to a customer")).toBeNull();
    expect(pick("What a stockholder meeting")).toBeNull(); // whole words only
    expect(pick("follow up the supplier", "stock")).toBeNull(); // a specialist thread is already direct
    expect(specialistForCommand({ threadAgent: "maestro", body: "follow up", specialists: [{ id: "x" }] })).toBeNull();
  });
  it("an owner chat message about follow-ups reaches the Stock specialist end to end", async () => {
    await addPo(`PO-F-${run}`, "Pemasok Contoh G", "CSMP-BRU-L", 8);
    const token = (await signInWithPassword(email, password))!.sessionToken;
    const chat = await loadChat(token);
    const maestro = chat.threads.find((t) => t.kind === "maestro")!;
    const { fake, gateway } = gw(OK);
    const sent = await sendChatMessage(token, { threadId: maestro.id, body: "Please follow up the supplier for CSMP-BRU-L" }, async () => gateway);
    expect(sent.route).toBe("command");
    const t = await task(sent.task!.id);
    expect(t.agent).toBe("stock");
    expect(t.origin).toBe("maestro");
    expect(t.status).toBe("pending_approval");
    expect(t.payload).toMatchObject({ action_type: FOLLOWUP_ACTION_TYPE, fields: { po_reference: `PO-F-${run}`, quantity: 8, supplier: "Pemasok Contoh G" } });
    expect(fake.calls).toHaveLength(1); // review only: the draft came from records
    // a question still goes to the Maestro, and a generic command still gets the generic Maestro agent
    const q = await sendChatMessage(token, { threadId: maestro.id, body: "What is waiting for my approval?" }, async () => gateway);
    expect(q.route).toBe("question");
    const generic = gw({ kind: "success", text: JSON.stringify({ action_type: "x.unknown", fields: { a: 1 } }) });
    const g = await sendChatMessage(token, { threadId: maestro.id, body: "Write a thank-you note for the new school year" }, async () => generic.gateway);
    expect((await task(g.task!.id)).agent).toBe("maestro");
  });
  it("a Maestro command cannot be forced onto an agent of another pack or from a specialist thread", async () => {
    const chat = await loadChat((await signInWithPassword(email, password))!.sessionToken);
    const stockThread = chat.threads.find((t) => t.agent === "stock")!;
    await expect(submitCommand(owner, gw(OK).gateway, { threadId: stockThread.id, body: "hello", agent: "stock" }, { packId: "retail" })).rejects.toThrow(/cannot take/);
    const maestro = chat.threads.find((t) => t.kind === "maestro")!;
    await expect(submitCommand(owner, gw(OK).gateway, { threadId: maestro.id, body: "hello", agent: "booking" }, { packId: "retail" })).rejects.toThrow(/cannot take/);
  });
});
