import { z } from "zod";
import type { PackDefinition } from "@/server/packs/registry";
import type { ExportEntity } from "@/server/exports/registry";

/** Retail Pack Playbook fragment: catalog with variants, low-stock threshold, follow-up template. */
const variant = z.strictObject({
  sku: z.string().trim().min(1),
  size: z.string().trim().min(1),
  /** Required per variant (founder decision, 30 Nov 2026). Stored in `variants.colour`. */
  colour: z.string().trim().min(1),
  /** Whole currency units (IDR has no minor unit in practice). */
  price: z.number().int().nonnegative(),
});

const product = z.strictObject({
  name: z.string().trim().min(1),
  variants: z.array(variant).min(1),
});

const catalog = z
  .strictObject({ products: z.array(product).min(1) })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    c.products.forEach((p, pi) =>
      p.variants.forEach((v, vi) => {
        if (seen.has(v.sku)) ctx.addIssue({ code: "custom", path: ["products", pi, "variants", vi, "sku"], message: "duplicate sku" });
        seen.add(v.sku);
      }),
    );
  });

export type RetailCatalog = z.infer<typeof catalog>;

export const retailPack: PackDefinition = {
  id: "retail",
  label: "Retail Pack",
  screens: [
    { id: "catalog", label: "Catalog" },
    { id: "stock", label: "Stock" },
  ],
  fragment: {
    catalog,
    thresholds: { lowStock: z.number().int().nonnegative() },
    templates: { supplierFollowUp: z.string().trim().min(1) },
  },
};

/**
 * The pack's tenant-scoped tables, in the export format of task 10.3. Columns are explicit
 * (no `select *`). Prices are not here: they stay in the Playbook catalog, which the export
 * already carries as `catalog.json`.
 */
export const retailExportEntities: readonly ExportEntity[] = [
  { name: "products", table: "products", columns: ["id", "tenant_id", "name", "category", "created_at", "updated_at"], orderBy: ["created_at", "id"], owner: "retail" },
  {
    name: "variants",
    table: "variants",
    columns: ["id", "tenant_id", "product_id", "size_label", "colour", "sku", "stock_qty", "created_at", "updated_at"],
    orderBy: ["created_at", "id"],
    owner: "retail",
  },
  { name: "suppliers", table: "suppliers", columns: ["id", "tenant_id", "name", "contact", "created_at", "updated_at"], orderBy: ["created_at", "id"], owner: "retail" },
  {
    name: "purchase_orders",
    table: "purchase_orders",
    columns: ["id", "tenant_id", "supplier_id", "status", "reference", "created_at", "updated_at"],
    orderBy: ["created_at", "id"],
    owner: "retail",
  },
  {
    name: "po_lines",
    table: "po_lines",
    columns: ["id", "tenant_id", "po_id", "variant_id", "qty_ordered", "qty_received", "created_at", "updated_at"],
    orderBy: ["created_at", "id"],
    owner: "retail",
  },
  { name: "goods_receipts", table: "goods_receipts", columns: ["id", "tenant_id", "po_id", "lines", "created_by", "created_at"], orderBy: ["created_at", "id"], owner: "retail" },
  {
    name: "sendable_followups",
    table: "sendable_followups",
    columns: ["id", "tenant_id", "task_id", "po_id", "po_line_id", "supplier_id", "variant_id", "revision", "message", "fields", "approved_by", "created_at"],
    orderBy: ["created_at", "id"],
    owner: "retail",
  },
];
