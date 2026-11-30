import type { TenantTx } from "@/server/dal";
import { getSpecialist, registerSpecialist } from "@/server/agents";
import { ActionRefusedError, getActionHandler, registerActionHandler, type ActionContext } from "@/server/approvals/actions";
import { getCheckerPack, numberEquality, readPath, registerCheckerPack, requiredFields, type Anomaly, type CheckRule } from "@/server/checker";
import { getActivePlaybook } from "@/server/playbook";
import { getAgentExecutor, registerAgentExecutor, type PrepareContext, type PreparedDraft } from "@/server/runtime/executors";
import { getUiLanguage } from "@/server/settings";
import type { TaskRow } from "@/server/tasks";
import { translate, type StringKey } from "@/i18n/strings";
import { LOW_STOCK_TASK_KIND, STALE_PO_TASK_KIND, STOCK_AGENT } from "./stock-routine";
/**
 * The Retail supplier follow-up flow (task 12.4, requirements 8.3 and 8.4, design §2.8).
 *
 *   owner command (chat) -> Stock specialist -> draft from the Playbook template, every value taken
 *   from records -> Checker (rules below) -> Approval Gate -> `sendable_followups` row, in the
 *   approval transaction. No live channel exists: "sendable" is an in-app record and nothing is sent.
 *
 * Facts never come from a model. The Stock executor prepares the draft in code (`prepare`): the
 * supplier, PO reference, item and quantity are read from the flagged variant's PO line, its PO and
 * its supplier, and the message is the Playbook template filled with those values. If any value
 * cannot be read from a record, no draft is produced (design amendment #21): the task stays Working
 * with an anomaly asking the owner to say which supplier / PO is meant, or to add the missing PO.
 * Nothing is ever invented to fill the template.
 *
 * PAYMENT (gate ruling 7.1, explicit statement): NO Retail action in this slice touches payment
 * state. The only Retail action here, `retail.followup.mark_sendable`, records an in-app draft as
 * sendable; it moves no money and no payment state, and the Retail tables have no price or amount
 * column. There is therefore no payment rule to register. The source-comparison rule for the one
 * value field that exists (the quantity, against the PO line's `qty_ordered`) is registered below
 * instead, together with the field-fidelity rules for supplier, PO reference, item and message.
 */
export const FOLLOWUP_ACTION_TYPE = "retail.followup.mark_sendable";
export const FOLLOWUP_SENDABLE_AUDIT_TYPE = "retail.followup_sendable";
export const RETAIL_CHECKER_PACK = "retail";
/** Words that send an owner's Maestro message to the Stock specialist (English and Indonesian). */
export const STOCK_KEYWORDS = [
  "stock",
  "stok",
  "follow up",
  "follow-up",
  "followup",
  "tindak lanjut",
  "tindaklanjut",
  "supplier",
  "pemasok",
  "purchase order",
  "restock",
] as const;
export const STOCK_EXECUTOR_SYSTEM =
  "You are the Stock specialist of a school-uniform shop assistant. Supplier follow-up drafts are prepared in code from the purchase order records; you never state a supplier, reference, item or quantity yourself.";
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
interface LineRecord {
  line_id: string;
  po_id: string;
  reference: string;
  supplier_id: string;
  supplier_name: string;
  variant_id: string;
  sku: string;
  product_name: string;
  size_label: string;
  qty_ordered: number;
}
const itemLabel = (r: LineRecord) => `${r.product_name} ${r.size_label} (${r.sku})`;
// Only a PO with status 'ordered' (placed, awaiting delivery) is a follow-up source. draft, received and
// closed POs are never chased. The same select backs the approval-time re-check, so a PO that stops being
// 'ordered' after the draft was checked fails that re-check (the records changed) instead of being marked sendable.
const LINE_SELECT = `select l.id as line_id, po.id as po_id, po.reference, s.id as supplier_id, s.name as supplier_name,
         v.id as variant_id, v.sku, p.name as product_name, v.size_label, l.qty_ordered
    from po_lines l
    join purchase_orders po on po.id = l.po_id and po.tenant_id = l.tenant_id and po.status = 'ordered'
    join suppliers s on s.id = po.supplier_id and s.tenant_id = po.tenant_id
    join variants v on v.id = l.variant_id and v.tenant_id = l.tenant_id
    join products p on p.id = v.product_id and p.tenant_id = v.tenant_id`;
/**
 * Fill the Playbook template. Every `{placeholder}` must have a value; an unknown or missing one
 * throws, so a draft is never produced with a hole or a guess in it.
 */
export function renderFollowUp(template: unknown, values: { supplier: string; poReference: string; item: string; quantity: number }): string {
  if (typeof template !== "string" || !template.trim()) throw new Error("the Playbook has no supplier follow-up template");
  const map: Record<string, string> = {
    supplier: values.supplier,
    poReference: values.poReference,
    item: values.item,
    quantity: String(values.quantity),
  };
  return template.replace(/\{(\w+)\}/g, (_m, key: string) => {
    if (!Object.prototype.hasOwnProperty.call(map, key) || map[key].trim() === "") throw new Error(`template placeholder {${key}} cannot be filled from records`);
    return map[key];
  });
}
/** The lines of 'ordered' POs with quantity still outstanding, narrowed to the given variants / POs when given. */
async function outstandingLines(tx: TenantTx, variantIds: string[] | null, poIds: string[] | null): Promise<LineRecord[]> {
  return tx.query<LineRecord>(
    `${LINE_SELECT}
      where l.qty_received < l.qty_ordered
        and ($1::uuid[] is null or l.variant_id = any($1::uuid[]))
        and ($2::uuid[] is null or l.po_id = any($2::uuid[]))
      order by po.created_at, po.reference, v.sku`,
    [variantIds, poIds],
  );
}
async function lineById(tx: TenantTx, lineId: unknown): Promise<LineRecord | null> {
  if (typeof lineId !== "string" || !UUID.test(lineId)) return null;
  return tx.maybeOne<LineRecord>(`${LINE_SELECT} where l.id = $1`, [lineId]);
}
const fill = (text: string, vars: Record<string, string>) => text.replace(/\{(\w+)\}/g, (m, k: string) => vars[k] ?? m);
/** What the draft's origin says about the item: a flagged variant, a stale PO, or nothing (a free command). */
const mentions = (command: string, needle: string) => command.toLowerCase().includes(needle.toLowerCase());
/**
 * Build the follow-up draft for one Stock task, or say what the owner must supply first.
 * Runs in the attempt's transaction (tenant-bound, RLS applies).
 */
export async function prepareFollowUp(ctx: PrepareContext): Promise<PreparedDraft> {
  const { tx, task, command } = ctx;
  const lang = await getUiLanguage(tx);
  const text = (key: StringKey, vars: Record<string, string> = {}) => fill(translate(lang, key), vars);
  const kind = readPath(task.payload, "kind");
  let variantIds: string[] | null = null;
  let poIds: string[] | null = null;
  let itemName = "";
  if (kind === LOW_STOCK_TASK_KIND) {
    const id = readPath(task.payload, "variant_id");
    variantIds = typeof id === "string" && UUID.test(id) ? [id] : [];
    itemName = [readPath(task.payload, "product_name"), readPath(task.payload, "size"), readPath(task.payload, "sku") ? `(${readPath(task.payload, "sku")})` : ""]
      .filter((x) => typeof x === "string" && x)
      .join(" ");
  } else if (kind === STALE_PO_TASK_KIND) {
    const id = readPath(task.payload, "purchase_order_id");
    poIds = typeof id === "string" && UUID.test(id) ? [id] : [];
    itemName = String(readPath(task.payload, "reference") ?? "");
  } else {
    // A free owner command: the item is whatever SKU or PO reference the command names.
    const variants = await tx.query<{ id: string; sku: string }>("select id, sku from variants");
    const pos = await tx.query<{ id: string; reference: string }>("select id, reference from purchase_orders");
    const v = variants.filter((x) => mentions(command, x.sku));
    const p = pos.filter((x) => mentions(command, x.reference));
    if (v.length === 0 && p.length === 0) return { kind: "needs_input", message: text("followup.needs.noItem") };
    if (v.length > 0) variantIds = v.map((x) => x.id);
    if (p.length > 0) poIds = p.map((x) => x.id);
    itemName = [...v.map((x) => x.sku), ...p.map((x) => x.reference)].join(", ");
  }
  let candidates = await outstandingLines(tx, variantIds, poIds);
  if (candidates.length > 1) {
    // The owner may have said which one (a PO reference or SKU in the command).
    const named = candidates.filter((c) => mentions(command, c.reference) || mentions(command, c.sku));
    if (named.length > 0) candidates = named;
  }
  if (candidates.length === 0) return { kind: "needs_input", message: text("followup.needs.noPo", { item: itemName || "?" }) };
  if (candidates.length > 1) {
    const options = candidates.map((c) => `${c.reference} / ${c.sku}`).join("; ");
    return { kind: "needs_input", message: text("followup.needs.choose", { options }) };
  }
  const c = candidates[0];
  const template = (await getActivePlaybook(tx)).templates.supplierFollowUp;
  const message = renderFollowUp(template, { supplier: c.supplier_name, poReference: c.reference, item: itemLabel(c), quantity: c.qty_ordered });
  const origin = Object.fromEntries(Object.entries(task.payload ?? {}).filter(([k]) => !["action_type", "fields", "source"].includes(k)));
  return {
    kind: "draft",
    payload: {
      ...origin,
      action_type: FOLLOWUP_ACTION_TYPE,
      fields: { supplier: c.supplier_name, po_reference: c.reference, item: itemLabel(c), quantity: c.qty_ordered, message },
      // The record the draft was taken from. Not an owner-editable field: the Checker re-reads the records through it.
      source: { po_line_id: c.line_id },
    },
  };
}
/** Verified source records for one follow-up draft (design §2.4), read through the task's recorded PO line. */
export async function loadFollowUpSources(tx: TenantTx, task: TaskRow): Promise<Record<string, unknown>> {
  const rec = await lineById(tx, readPath(task.payload, "source.po_line_id"));
  if (!rec) return {};
  const template = (await getActivePlaybook(tx)).templates.supplierFollowUp;
  return {
    template,
    line: { id: rec.line_id, item: itemLabel(rec), qty_ordered: rec.qty_ordered },
    po: { id: rec.po_id, reference: rec.reference },
    supplier: { id: rec.supplier_id, name: rec.supplier_name },
  };
}
/** The draft text equals the record's text exactly (trimmed). A missing source value fails: nothing is guessed. */
function textEquality(id: string, specs: readonly { field: string; source: string }[], actionTypes: readonly string[]): CheckRule {
  return {
    id,
    actionTypes,
    check: ({ fields, sources }) => {
      const out: Anomaly[] = [];
      for (const { field, source } of specs) {
        const draft = readPath(fields, field);
        const truth = readPath(sources, source);
        if (typeof truth !== "string" || truth.trim() === "") out.push({ rule: id, field, message: `source value "${source}" is missing; "${field}" cannot be verified` });
        else if (typeof draft !== "string" || draft.trim() !== truth.trim()) out.push({ rule: id, field, message: `"${field}" is ${JSON.stringify(draft)} but source "${source}" is ${JSON.stringify(truth)}` });
      }
      return out;
    },
  };
}
/** The message is exactly the Playbook template filled with the draft's own (verified) fields. */
const messageFromTemplate: CheckRule = {
  id: "retail.followup.message",
  actionTypes: [FOLLOWUP_ACTION_TYPE],
  check: ({ fields, sources }) => {
    try {
      const expected = renderFollowUp(readPath(sources, "template"), {
        supplier: String(readPath(fields, "supplier") ?? ""),
        poReference: String(readPath(fields, "po_reference") ?? ""),
        item: String(readPath(fields, "item") ?? ""),
        quantity: Number(readPath(fields, "quantity")),
      });
      return readPath(fields, "message") === expected ? [] : [{ rule: "retail.followup.message", field: "message", message: "the message does not match the Playbook template filled with the draft's fields" }];
    } catch (e) {
      return [{ rule: "retail.followup.message", field: "message", message: `the message cannot be verified: ${(e as Error).message}` }];
    }
  },
};
const ONLY = [FOLLOWUP_ACTION_TYPE] as const;
/** The Retail Checker rules (registered into the 6.1 registry under pack "retail"). */
export const followUpRules: readonly CheckRule[] = [
  requiredFields("retail.followup.required", ["supplier", "po_reference", "item", "quantity", "message"], ONLY),
  textEquality(
    "retail.followup.fidelity",
    [
      { field: "supplier", source: "supplier.name" },
      { field: "po_reference", source: "po.reference" },
      { field: "item", source: "line.item" },
    ],
    ONLY,
  ),
  // The one value field (no payment amounts exist in Retail): quantity equals the PO line's qty_ordered.
  numberEquality("retail.followup.quantity", [{ field: "quantity", source: "line.qty_ordered" }], ONLY),
  messageFromTemplate,
];
/** The records changed after the draft was checked, so it no longer matches them. Nothing was marked sendable. */
export class FollowUpRecordsChangedError extends ActionRefusedError {
  constructor(readonly anomalies: Anomaly[]) {
    super(`the purchase order records changed since the draft was checked: ${anomalies.map((a) => a.message).join("; ")}`);
    this.name = "FollowUpRecordsChangedError";
  }
}
/**
 * The approval handler. Runs INSIDE the approval transaction (ctx.tx is the gate's DAL transaction):
 * it re-reads the records, refuses if they no longer match the checked draft, then inserts the one
 * `sendable_followups` row and its audit entry. The gate writes the decision in the same transaction,
 * so the sendable record, its audit entry, the Done transition and the decision commit or roll back together.
 */
export async function markFollowUpSendable(ctx: ActionContext): Promise<Record<string, unknown>> {
  const { tx, task, fields } = ctx;
  const rec = await lineById(tx, readPath(task.payload, "source.po_line_id"));
  if (!rec) throw new FollowUpRecordsChangedError([{ rule: "retail.followup.source", message: "the purchase order line is no longer on record as part of an ordered purchase order" }]);
  const sources = await loadFollowUpSources(tx, task);
  const drift = followUpRules.flatMap((r) => r.check({ fields, sources }));
  if (drift.length > 0) throw new FollowUpRecordsChangedError(drift);
  const row = await tx.insert<{ id: string }>("sendable_followups", {
    task_id: task.id,
    po_id: rec.po_id,
    po_line_id: rec.line_id,
    supplier_id: rec.supplier_id,
    variant_id: rec.variant_id,
    revision: ctx.revision,
    message: fields.message,
    fields: JSON.stringify(fields),
    approved_by: ctx.decidedBy,
  });
  await tx.audit(
    FOLLOWUP_SENDABLE_AUDIT_TYPE,
    { followup_id: row.id, revision: ctx.revision, po_reference: rec.reference, supplier: rec.supplier_name, sku: rec.sku, quantity: rec.qty_ordered, sent: false },
    task.id,
  );
  return { sendableFollowUpId: row.id };
}
/**
 * Register everything the follow-up flow needs, once (idempotent): the Checker rules, the approval
 * handler, the Stock specialist (with the keywords that route Maestro messages to it) and the Stock
 * executor.
 */
export function registerRetailFollowUp(): void {
  if (!getCheckerPack(RETAIL_CHECKER_PACK)) registerCheckerPack({ packId: RETAIL_CHECKER_PACK, rules: followUpRules, loadSources: loadFollowUpSources });
  if (!getActionHandler(FOLLOWUP_ACTION_TYPE)) {
    // `execute`, not `payment`: this action touches no payment state (see the module comment).
    registerActionHandler({ type: FOLLOWUP_ACTION_TYPE, gated: true, execute: markFollowUpSendable, cancel: async () => 0 });
  }
  if (!getSpecialist(STOCK_AGENT)) registerSpecialist({ id: STOCK_AGENT, pack: "retail", label: "Stock", keywords: STOCK_KEYWORDS });
  if (!getAgentExecutor(STOCK_AGENT)) registerAgentExecutor(STOCK_AGENT, { system: STOCK_EXECUTOR_SYSTEM, prepare: prepareFollowUp });
}
