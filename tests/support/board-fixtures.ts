import { randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { hashPassword } from "../../src/server/auth/password";
import { getTaskHistory } from "../../src/server/audit";
import { withTenant, type Caller } from "../../src/server/dal";
import { activatePlaybook } from "../../src/server/playbook";
import type { TaskRow, TaskStatus } from "../../src/server/tasks";
import { checkedTransition } from "./checked-transition";

import { prepareFollowUp, FOLLOWUP_SENDABLE_AUDIT_TYPE } from "../../apps/toko-seragam-retail/src/followup";
/**
 * Synthetic tenants and tasks for the board's browser tests (task 9.2). Built through the server modules, never raw SQL on status.
 *
 * Task 12.4: the group-9 stand-in action (`e2e.board.confirm`) and its stub checker are gone from src/.
 *  - `createBoardTask` makes DISPLAY tasks: their action type is registered nowhere, so they can be
 *    shown, rejected or expire, but never approved.
 *  - `createFollowUpTask` makes a task the real Retail action can approve: it writes real supplier / PO
 *    records and builds the draft with the pack's own `prepareFollowUp` (a Retail tenant is required).
 */
export const DISPLAY_ACTION_TYPE = "board.fixture.display";
export interface BoardTenant {
  tenantId: string;
  email: string;
  password: string;
  agent: Caller;
  pack: "services" | "retail";
}
let fixtureSeq = 0;
export async function createBoardTenant(label: string, run: string, pack: "services" | "retail" = "services"): Promise<BoardTenant> {
  const tenantId = randomUUID();
  const email = `board-${label}-${run}@e2e.example`;
  const password = `pw-${randomBytes(12).toString("base64url")}`;
  const system: Caller = { tenantId, actor: "system", actorId: `e2e-board-${run}` };
  const doc = JSON.parse(readFileSync(pack === "retail" ? "apps/toko-seragam-retail/playbook.json" : "apps/denana-services/playbook.json", "utf8"));
  await withTenant(
    system,
    async (tx) => {
      await tx.query("insert into tenants (id, name, type, status) values ($1, $2, 'pending', 'inactive')", [tenantId, `Board ${label} ${run}`]);
      await tx.insert("profiles", { email, password_hash: await hashPassword(password), role: "owner" });
    },
    "service",
  );
  if (!(await activatePlaybook(system, doc)).ok) throw new Error("playbook activation failed");
  return { tenantId, email, password, pack, agent: { tenantId, actor: "agent", actorId: `e2e-board-agent-${run}` } };
}

type Tx = import("../../src/server/dal").TenantTx;
const PATH: Partial<Record<TaskStatus | "overdue", TaskStatus[]>> = {
  working: ["working"],
  in_review: ["working", "in_review"],
  pending_approval: ["working", "in_review", "pending_approval"],
  overdue: ["working", "in_review", "pending_approval"],
  done: ["working", "in_review", "done"],
};
/** Drive a queued task to `status` through the state machine. `overdue` = Pending Approval whose deadline has passed (not yet swept). */
async function driveTo(tx: Tx, id: string, status: TaskStatus | "overdue"): Promise<string> {
  for (const s of PATH[status] ?? []) await checkedTransition(tx, id, s);
  if (status === "failed") {
    await checkedTransition(tx, id, "working");
    await checkedTransition(tx, id, "failed", { error: "model unavailable" });
  }
  if (status === "overdue") await tx.query("update tasks set approval_expires_at = clock_timestamp() - interval '1 minute' where id = $1", [id]);
  return id;
}
/** Create a display task (never approvable: its action type is registered nowhere) and drive it to `status`. */
export async function createBoardTask(
  t: BoardTenant,
  title: string,
  status: TaskStatus | "overdue",
  fields: Record<string, string | number | boolean> = { customer: "Contoh Pelanggan", slot: "10:00" },
): Promise<string> {
  const payload = { action_type: DISPLAY_ACTION_TYPE, fields };
  return withTenant(t.agent, async (tx) => {
    const r = await tx.insert<{ id: string }>("tasks", { title, origin: "direct", agent: "booking", created_by: t.agent.actorId, payload: JSON.stringify(payload) });
    return driveTo(tx, r.id, status);
  });
}
/**
 * Create a supplier follow-up task the real Retail action can approve (Retail tenant required): real
 * supplier, product, variant, purchase order and PO line records, and the draft built by the pack's
 * own `prepareFollowUp`. Returns the task id and the values the draft carries.
 */
export async function createFollowUpTask(
  t: BoardTenant,
  title: string,
  status: TaskStatus | "overdue",
): Promise<{ id: string; supplier: string; poReference: string; sku: string; quantity: number }> {
  if (t.pack !== "retail") throw new Error("createFollowUpTask needs a Retail board tenant");
  const n = String(++fixtureSeq).padStart(4, "0");
  const sku = `FX-${n}`;
  const poReference = `PO-FX-${n}`;
  const supplier = `Pemasok Contoh ${n}`;
  const quantity = 12;
  return withTenant(t.agent, async (tx) => {
    const product = await tx.insert<{ id: string }>("products", { name: `Kemeja Contoh ${n}` });
    const variant = await tx.insert<{ id: string }>("variants", { product_id: product.id, size_label: "M", colour: "Putih", sku, stock_qty: 2 });
    const sup = await tx.insert<{ id: string }>("suppliers", { name: supplier });
    const po = await tx.insert<{ id: string }>("purchase_orders", { supplier_id: sup.id, reference: poReference, status: "ordered" });
    await tx.insert("po_lines", { po_id: po.id, variant_id: variant.id, qty_ordered: quantity, qty_received: 0 });
    const r = await tx.insert<TaskRow>("tasks", { title, origin: "direct", agent: "stock", created_by: t.agent.actorId, payload: "{}" });
    const prepared = await prepareFollowUp({ tx, task: r, command: `Follow up ${sku}` });
    if (prepared.kind !== "draft") throw new Error(`fixture draft was not prepared: ${prepared.message}`);
    await tx.query("update tasks set payload = $2::jsonb where id = $1", [r.id, JSON.stringify(prepared.payload)]);
    await driveTo(tx, r.id, status);
    return { id: r.id, supplier, poReference, sku, quantity };
  });
}
export async function taskState(t: BoardTenant, id: string): Promise<{ status: string; revision: number; decisions: number; executions: number; anomaly: string | null }> {
  return withTenant(t.agent, async (tx) => {
    const row = await tx.getById<{ status: string; payload_revision: number; anomaly: string | null }>("tasks", id);
    const history = await getTaskHistory(tx, id);
    return {
      status: row.status,
      revision: row.payload_revision,
      anomaly: row.anomaly,
      decisions: history.filter((e) => e.type === "approval.decision").length,
      // Executions = rows the real Retail handler wrote (one `retail.followup_sendable` audit entry each).
      executions: history.filter((e) => e.type === FOLLOWUP_SENDABLE_AUDIT_TYPE).length,
    };
  });
}
