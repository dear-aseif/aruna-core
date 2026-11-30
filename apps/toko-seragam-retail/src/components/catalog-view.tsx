"use client";
import { useState } from "react";
import { Button } from "@/components/button";
import { useT } from "@/components/i18n-provider";
import type { CatalogModel, CatalogProduct, CatalogVariant } from "../owner";
import { ProductEditForm, VariantEditForm } from "./catalog-edit-forms";
import { formatPrice } from "./format";
function VariantRow({ variant }: { variant: CatalogVariant }) {
  const { t, lang } = useT();
  const [editing, setEditing] = useState(false);
  if (editing) return <li><VariantEditForm variant={variant} onDone={() => setEditing(false)} /></li>;
  return (
    <li data-testid="variant-row" data-sku={variant.sku} className="flex items-center justify-between gap-snug rounded-control border border-border p-cozy">
      <dl className="flex flex-col gap-tight text-caption">
        <div className="flex gap-cozy"><dt className="text-ink-muted">{t("retail.field.size")}</dt><dd data-testid="variant-size" className="text-ink">{variant.size}</dd></div>
        <div className="flex gap-cozy"><dt className="text-ink-muted">{t("retail.field.colour")}</dt><dd data-testid="variant-colour" className="text-ink">{variant.colour ?? ""}</dd></div>
        <div className="flex gap-cozy"><dt className="text-ink-muted">{t("retail.field.sku")}</dt><dd data-testid="variant-sku" className="text-ink">{variant.sku}</dd></div>
        {variant.price !== null ? (
          <div className="flex gap-cozy"><dt className="text-ink-muted">{t("retail.field.price")}</dt><dd data-testid="variant-price" className="text-ink">{formatPrice(variant.price, lang)}</dd></div>
        ) : null}
      </dl>
      <Button variant="outline" size="sm" onClick={() => setEditing(true)} className="min-h-tap" aria-label={`${t("retail.catalog.editVariant")} ${variant.sku}`}>{t("retail.edit")}</Button>
    </li>
  );
}
function ProductCard({ product }: { product: CatalogProduct }) {
  const { t } = useT();
  const [editing, setEditing] = useState(false);
  return (
    <article data-testid="product-card" data-product-id={product.id} className="flex flex-col gap-snug rounded-control border border-border bg-surface p-cozy">
      {editing ? (
        <ProductEditForm product={product} onDone={() => setEditing(false)} />
      ) : (
        <div className="flex items-center justify-between gap-snug">
          <h2 data-testid="product-name" className="text-body font-semibold text-ink">{product.name}</h2>
          <Button variant="outline" size="sm" onClick={() => setEditing(true)} className="min-h-tap" aria-label={`${t("retail.catalog.editProduct")} ${product.name}`}>{t("retail.edit")}</Button>
        </div>
      )}
      <h3 className="text-caption font-semibold text-ink-soft">{t("retail.catalog.variants")}</h3>
      <ul className="flex flex-col gap-snug">
        {product.variants.map((v) => <VariantRow key={v.id} variant={v} />)}
      </ul>
    </article>
  );
}
/** Frame 9, Catalog: products with their variants, owner-editable. Renders what the server sent. */
export function CatalogView({ model }: { model: CatalogModel }) {
  const { t, nav } = useT();
  return (
    <section className="flex flex-col gap-gutter" data-testid="catalog-view">
      <h1 className="text-title font-semibold">{nav({ id: "retail:catalog", label: "catalog" })}</h1>
      <p className="text-body text-ink-muted">{t("retail.catalog.intro")}</p>
      {model.products.length === 0 ? (
        <p data-testid="catalog-empty" className="rounded-control border border-border p-cozy text-body text-ink-muted">{t("retail.catalog.empty")}</p>
      ) : (
        model.products.map((p) => <ProductCard key={p.id} product={p} />)
      )}
    </section>
  );
}
