"use client";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/button";
import { useT } from "@/components/i18n-provider";
import type { StockModel, StockRow } from "../owner";
import type { StockChange } from "../stock-service";
import { Field } from "./field";
import { LowStockBadge } from "./low-stock-badge";
import { useSave } from "./use-save";
function StockEditForm({ row, onDone }: { row: StockRow; onDone: (c: StockChange | null) => void }) {
  const { t } = useT();
  const [value, setValue] = useState(String(row.quantity));
  const [invalid, setInvalid] = useState(false);
  const { save, busy, error } = useSave({ invalid_input: "retail.stock.err" });
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (!/^\d{1,7}$/.test(value.trim())) return setInvalid(true);
    setInvalid(false);
    const r = await save<{ change: StockChange }>(`/api/workspace/retail/stock/${row.variantId}`, { quantity: Number(value.trim()) });
    if (r) onDone(r.change);
  }
  return (
    <form onSubmit={submit} data-testid="stock-edit-form" aria-label={t("retail.stock.edit")} className="flex flex-col gap-snug rounded-control border border-border-strong bg-surface-muted p-cozy">
      <h3 className="text-body font-semibold text-ink">{t("retail.stock.edit")}: {row.sku}</h3>
      <Field id={`stock-qty-${row.variantId}`} label={t("retail.stock.newQuantity")} type="text" inputMode="numeric" value={value} onChange={(e) => setValue(e.target.value)} />
      {invalid || error ? <p role="alert" className="text-caption text-danger">{t(invalid ? "retail.stock.err" : error!)}</p> : null}
      <div className="flex gap-snug">
        <Button type="submit" disabled={busy} className="min-h-tap flex-1">{busy ? t("retail.saving") : t("retail.save")}</Button>
        <Button variant="outline" disabled={busy} onClick={() => onDone(null)} className="min-h-tap flex-1">{t("retail.cancel")}</Button>
      </div>
    </form>
  );
}
function Row({ row }: { row: StockRow }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);
  const [last, setLast] = useState(null as StockChange | null);
  if (editing)
    return (
      <li>
        <StockEditForm row={row} onDone={(c) => { setEditing(false); if (c) setLast(c); }} />
      </li>
    );
  return (
    <li data-testid="stock-row" data-sku={row.sku} data-low={row.low ? "true" : "false"} className="flex flex-col gap-snug rounded-control border border-border bg-surface p-cozy">
      <div className="flex items-start justify-between gap-snug">
        <div className="flex flex-col gap-tight">
          <span className="text-body font-semibold text-ink">{row.productName}</span>
          <span className="text-caption text-ink-muted">{[row.size, row.colour].filter(Boolean).join(" · ")} · <span data-testid="stock-sku">{row.sku}</span></span>
        </div>
        {row.low ? <LowStockBadge /> : null}
      </div>
      <div className="flex items-center justify-between gap-snug">
        <p className="text-body text-ink">{t("retail.stock.quantity")}: <span data-testid="stock-qty" className="font-semibold">{row.quantity}</span></p>
        <Button variant="outline" size="sm" onClick={() => setEditing(true)} className="min-h-tap" aria-label={`${t("retail.stock.edit")} ${row.sku}`}>{t("retail.edit")}</Button>
      </div>
      {last ? (
        <p role="status" data-testid="stock-saved" className="text-caption text-ink-soft">
          {last.changed ? `${t("retail.stock.changed")} ${last.before} → ${last.after}` : t("retail.stock.unchanged")}
        </p>
      ) : null}
    </li>
  );
}
/** Frame 10, Stock: stock per variant, flagged at the Playbook threshold the server sent. */
export function StockView({ model }: { model: StockModel }) {
  const { t, nav } = useT();
  return (
    <section className="flex flex-col gap-gutter" data-testid="stock-view">
      <h1 className="text-title font-semibold">{nav({ id: "retail:stock", label: "stock" })}</h1>
      <p className="text-body text-ink-muted">{t("retail.stock.intro")}</p>
      <dl className="flex gap-gutter rounded-control border border-border bg-surface p-cozy text-caption">
        <div className="flex flex-col gap-tight"><dt className="text-ink-muted">{t("retail.stock.threshold")}</dt><dd data-testid="stock-threshold" className="text-body font-semibold text-ink">{model.lowStockThreshold}</dd></div>
        <div className="flex flex-col gap-tight"><dt className="text-ink-muted">{t("retail.stock.lowCount")}</dt><dd data-testid="stock-low-count" className="text-body font-semibold text-ink">{model.lowCount}</dd></div>
      </dl>
      {model.rows.length === 0 ? (
        <p data-testid="stock-empty" className="rounded-control border border-border p-cozy text-body text-ink-muted">{t("retail.stock.empty")}</p>
      ) : (
        <ul className="flex flex-col gap-snug">
          {model.rows.map((r) => <Row key={r.variantId} row={r} />)}
        </ul>
      )}
    </section>
  );
}
