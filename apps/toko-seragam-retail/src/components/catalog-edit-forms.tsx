"use client";
import { useState, type FormEvent } from "react";
import { Button } from "@/components/button";
import { useT } from "@/components/i18n-provider";
import type { CatalogProduct, CatalogVariant } from "../owner";
import { Field } from "./field";
import { useSave } from "./use-save";
const ERRORS = { invalid_input: "retail.err.invalid", sku_taken: "retail.err.skuTaken" } as const;
function Actions(props: { busy: boolean; onCancel: () => void }) {
  const { t } = useT();
  return (
    <div className="flex gap-snug">
      <Button type="submit" disabled={props.busy} className="min-h-tap flex-1">{props.busy ? t("retail.saving") : t("retail.save")}</Button>
      <Button variant="outline" disabled={props.busy} onClick={props.onCancel} className="min-h-tap flex-1">{t("retail.cancel")}</Button>
    </div>
  );
}
/** Edit form for a product's name. Posts to the server, which validates and audits. */
export function ProductEditForm({ product, onDone }: { product: CatalogProduct; onDone: () => void }) {
  const { t } = useT();
  const [name, setName] = useState(product.name);
  const { save, busy, error } = useSave(ERRORS);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (await save(`/api/workspace/retail/catalog/products/${product.id}`, { name })) onDone();
  }
  return (
    <form onSubmit={submit} data-testid="product-edit-form" aria-label={t("retail.catalog.editProduct")} className="flex flex-col gap-snug rounded-control border border-border-strong bg-surface-muted p-cozy">
      <h3 className="text-body font-semibold text-ink">{t("retail.catalog.editProduct")}</h3>
      <Field id={`product-name-${product.id}`} label={t("retail.field.product")} value={name} maxLength={120} onChange={(e) => setName(e.target.value)} />
      {error ? <p role="alert" className="text-caption text-danger">{t(error)}</p> : null}
      <Actions busy={busy} onCancel={onDone} />
    </form>
  );
}
/** Edit form for a variant's size, colour and SKU. */
export function VariantEditForm({ variant, onDone }: { variant: CatalogVariant; onDone: () => void }) {
  const { t } = useT();
  const [size, setSize] = useState(variant.size);
  const [colour, setColour] = useState(variant.colour ?? "");
  const [sku, setSku] = useState(variant.sku);
  const { save, busy, error } = useSave(ERRORS);
  async function submit(e: FormEvent) {
    e.preventDefault();
    if (await save(`/api/workspace/retail/catalog/variants/${variant.id}`, { size, colour, sku })) onDone();
  }
  const id = (f: string) => `variant-${f}-${variant.id}`;
  return (
    <form onSubmit={submit} data-testid="variant-edit-form" aria-label={t("retail.catalog.editVariant")} className="flex flex-col gap-snug rounded-control border border-border-strong bg-surface-muted p-cozy">
      <h3 className="text-body font-semibold text-ink">{t("retail.catalog.editVariant")}</h3>
      <Field id={id("size")} label={t("retail.field.size")} value={size} maxLength={40} onChange={(e) => setSize(e.target.value)} />
      <Field id={id("colour")} label={t("retail.field.colour")} value={colour} maxLength={40} onChange={(e) => setColour(e.target.value)} />
      <Field id={id("sku")} label={t("retail.field.sku")} value={sku} maxLength={60} onChange={(e) => setSku(e.target.value)} />
      {error ? <p role="alert" className="text-caption text-danger">{t(error)}</p> : null}
      <Actions busy={busy} onCancel={onDone} />
    </form>
  );
}
