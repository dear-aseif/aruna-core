import { CrossTenantReferenceError, type TenantTx } from "@/server/dal";
import { addStock } from "./stock-service";
/**
 * Goods receipt (task 12.5, design §2.8 amendment #20, requirement 8.5).
 *
 * The quantity on each line is a DELTA: what arrived in this receipt event. Each receipt is one
 * immutable `goods_receipts` row whose id (supplied by the caller) is the idempotency key. In ONE
 * transaction (the caller's DAL transaction) a new receipt: records the row, raises each variant's
 * stock by exactly the delta through the stock service, accumulates `po_lines.qty_received`, moves
 * the PO to 'received' when every line is fully received, and writes its audit entries (including
 * the anomaly entry for any over-receipt). Re-submitting the same receipt id changes nothing.
 *
 * PO status rules: receipts are accepted only against a PO whose status is 'ordered'.
 *   ordered -> ordered   some line still has received < ordered (partial; normal, no anomaly)
 *   ordered -> received  every line has received >= ordered
 * draft, received and closed POs refuse a NEW receipt (nothing written). A replay of an already
 * recorded receipt id is answered from the record whatever the PO status is now.
 *
 * Variance = accumulated qty_received - qty_ordered per line. Over-receipt (> 0) is recorded in
 * full, never capped, and flagged as an anomaly.
 */
export const GOODS_RECEIPT_AUDIT_TYPE = "retail.goods_receipt_recorded";
export const GOODS_RECEIPT_ANOMALY_AUDIT_TYPE = "retail.goods_receipt_anomaly";
export const RECEIVABLE_PO_STATUS = "ordered";

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

/** Malformed receipt: bad ids, a quantity that is not a positive whole number, no or duplicate lines. Nothing written. */
export class InvalidReceiptError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidReceiptError";
  }
}
/** The purchase order is not 'ordered' (draft, received or closed), so it cannot take a new receipt. Nothing written. */
export class ReceiptPoNotOrderedError extends Error {
  constructor(readonly status: string) {
    super(`goods can only be received against an ordered purchase order (this one is ${status})`);
    this.name = "ReceiptPoNotOrderedError";
  }
}
/** The receipt id was already used for a different receipt (other PO or other quantities). Nothing written. */
export class ReceiptConflictError extends Error {
  constructor() {
    super("this receipt id was already used for a different receipt");
    this.name = "ReceiptConflictError";
  }
}

export interface ReceiptLineInput {
  po_line_id: string;
  qty: number;
}
export interface ReceiptInput {
  receiptId: string;
  poId: string;
  lines: ReceiptLineInput[];
}
export interface ReceiptLineResult {
  poLineId: string;
  variantId: string;
  sku: string;
  /** The delta of this receipt. */
  qty: number;
  qtyOrdered: number;
  /** Accumulated over all receipts of the line (current value). */
  qtyReceived: number;
  /** qtyReceived - qtyOrdered. Negative = still outstanding, positive = over-receipt. */
  variance: number;
  overReceived: boolean;
}
export interface ReceiptResult {
  receiptId: string;
  poId: string;
  poReference: string;
  poStatus: string;
  /** True when this id was already recorded: nothing was changed by this call. */
  replayed: boolean;
  lines: ReceiptLineResult[];
  /** True when any line is over-received (an anomaly for the owner). */
  anomaly: boolean;
}

/** Validate and normalise the raw input (pure). Lines are sorted by po_line_id. */
export function parseReceiptInput(raw: unknown): ReceiptInput {
  const o = (raw ?? {}) as { receiptId?: unknown; poId?: unknown; lines?: unknown };
  if (typeof o.receiptId !== "string" || !UUID.test(o.receiptId)) throw new InvalidReceiptError("receiptId must be a uuid");
  if (typeof o.poId !== "string" || !UUID.test(o.poId)) throw new InvalidReceiptError("poId must be a uuid");
  if (!Array.isArray(o.lines) || o.lines.length === 0) throw new InvalidReceiptError("a receipt needs at least one line");
  const seen = new Set<string>();
  const lines = o.lines.map((l: { po_line_id?: unknown; qty?: unknown }) => {
    if (typeof l?.po_line_id !== "string" || !UUID.test(l.po_line_id)) throw new InvalidReceiptError("po_line_id must be a uuid");
    if (typeof l.qty !== "number" || !Number.isInteger(l.qty) || l.qty <= 0) throw new InvalidReceiptError("qty must be a positive whole number");
    const id = l.po_line_id.toLowerCase();
    if (seen.has(id)) throw new InvalidReceiptError("a line appears twice in one receipt");
    seen.add(id);
    return { po_line_id: id, qty: l.qty };
  });
  lines.sort((a, b) => a.po_line_id.localeCompare(b.po_line_id));
  return { receiptId: o.receiptId.toLowerCase(), poId: o.poId.toLowerCase(), lines };
}

interface PoRow {
  id: string;
  reference: string;
  status: string;
}
interface LineRow {
  id: string;
  po_id: string;
  variant_id: string;
  qty_ordered: number;
  qty_received: number;
}

const sameLines = (stored: unknown, lines: ReceiptLineInput[]): boolean => {
  if (!Array.isArray(stored) || stored.length !== lines.length) return false;
  const key = (l: { po_line_id?: unknown; qty?: unknown }) => `${String(l.po_line_id).toLowerCase()}:${String(l.qty)}`;
  const a = stored.map(key).sort();
  const b = lines.map(key).sort();
  return a.every((k, i) => k === b[i]);
};

async function buildResult(tx: TenantTx, po: PoRow, input: ReceiptInput, replayed: boolean): Promise<ReceiptResult> {
  const rows = await tx.query<{ id: string; variant_id: string; sku: string; qty_ordered: number; qty_received: number }>(
    `select l.id, l.variant_id, v.sku, l.qty_ordered, l.qty_received
       from po_lines l join variants v on v.id = l.variant_id and v.tenant_id = l.tenant_id
      where l.id = any($1::uuid[])`,
    [input.lines.map((l) => l.po_line_id)],
  );
  const status = (await tx.getById<PoRow>("purchase_orders", po.id)).status;
  const lines = input.lines.map((l): ReceiptLineResult => {
    const r = rows.find((x) => x.id === l.po_line_id)!;
    const variance = r.qty_received - r.qty_ordered;
    return { poLineId: r.id, variantId: r.variant_id, sku: r.sku, qty: l.qty, qtyOrdered: r.qty_ordered, qtyReceived: r.qty_received, variance, overReceived: variance > 0 };
  });
  return { receiptId: input.receiptId, poId: po.id, poReference: po.reference, poStatus: status, replayed, lines, anomaly: lines.some((l) => l.overReceived) };
}

/**
 * Record one goods receipt. Runs in the caller's DAL transaction: any throw rolls everything back.
 * A PO, receipt id or line that is not visible to the caller's tenant is a cross-tenant reference
 * (CrossTenantReferenceError; the DAL rolls back and audits the refusal).
 */
export async function recordGoodsReceipt(tx: TenantTx, rawInput: unknown): Promise<ReceiptResult> {
  const input = parseReceiptInput(rawInput);
  // Lock the PO first: concurrent receipts of one PO (including two submissions of one id) run one after another.
  const po = await tx.maybeOne<PoRow>("select id, reference, status from purchase_orders where id = $1 for update", [input.poId]);
  if (!po) throw new CrossTenantReferenceError("tenant_mismatch", "purchase_orders");

  const existing = await tx.maybeOne<{ po_id: string; lines: unknown }>("select po_id, lines from goods_receipts where id = $1", [input.receiptId]);
  if (existing) {
    if (existing.po_id !== po.id || !sameLines(existing.lines, input.lines)) throw new ReceiptConflictError();
    return buildResult(tx, po, input, true);
  }

  if (po.status !== RECEIVABLE_PO_STATUS) throw new ReceiptPoNotOrderedError(po.status);

  const lineRows = await tx.query<LineRow>("select id, po_id, variant_id, qty_ordered, qty_received from po_lines where id = any($1::uuid[]) order by id for update", [
    input.lines.map((l) => l.po_line_id),
  ]);
  const byId = new Map(lineRows.map((r) => [r.id, r]));
  for (const l of input.lines) {
    const row = byId.get(l.po_line_id);
    if (!row) throw new CrossTenantReferenceError("tenant_mismatch", "po_lines");
    if (row.po_id !== po.id) throw new InvalidReceiptError("a line does not belong to this purchase order");
  }

  // Claim the receipt id. DO NOTHING + no row returned means the id exists but is not visible to this
  // tenant, i.e. it belongs to another tenant: a cross-tenant reference.
  const claimed = await tx.query(
    `insert into goods_receipts (id, tenant_id, po_id, lines, created_by) values ($1, $2, $3, $4::jsonb, $5) on conflict (id) do nothing returning id`,
    [input.receiptId, tx.tenantId, po.id, JSON.stringify(input.lines), tx.caller.actorId],
  );
  if (claimed.length === 0) throw new CrossTenantReferenceError("tenant_mismatch", "goods_receipts");

  for (const l of input.lines) {
    const row = byId.get(l.po_line_id)!;
    await addStock(tx, row.variant_id, l.qty, "goods_receipt", { receipt_id: input.receiptId, po_id: po.id });
    await tx.updateById("po_lines", row.id, { qty_received: row.qty_received + l.qty, updated_at: new Date() });
  }

  const open = await tx.query<{ n: number }>("select count(*)::int as n from po_lines where po_id = $1 and qty_received < qty_ordered", [po.id]);
  if (open[0].n === 0) await tx.updateById("purchase_orders", po.id, { status: "received", updated_at: new Date() });

  const result = await buildResult(tx, po, input, false);
  const anomalies = result.lines.filter((l) => l.overReceived).map((l) => ({ po_line_id: l.poLineId, sku: l.sku, qty_ordered: l.qtyOrdered, qty_received: l.qtyReceived, variance: l.variance }));
  await tx.audit(GOODS_RECEIPT_AUDIT_TYPE, {
    receipt_id: input.receiptId,
    po_id: po.id,
    po_reference: po.reference,
    po_status: result.poStatus,
    lines: result.lines.map((l) => ({ po_line_id: l.poLineId, sku: l.sku, qty: l.qty, qty_ordered: l.qtyOrdered, qty_received: l.qtyReceived, variance: l.variance })),
    anomaly: anomalies.length > 0,
  });
  if (anomalies.length > 0) await tx.audit(GOODS_RECEIPT_ANOMALY_AUDIT_TYPE, { receipt_id: input.receiptId, po_id: po.id, po_reference: po.reference, over_received: anomalies });
  return result;
}
