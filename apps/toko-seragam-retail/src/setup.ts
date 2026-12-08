import type { PackSetupFragment, SetupParse } from "@/server/packs/registry";
/**
 * Retail Pack setup fragment (design amendment #32, S2, S7; task 18.3). The catalog item is a product with one
 * variant: name, variant (SKU, size, colour: founder ruling "SKU, ukuran, warna"), price. The low-stock
 * threshold is asked once. The supplier follow-up template is filled by code and never asked.
 */
const squash = (s: string) => s.trim().replace(/\s+/g, " ");
const REASON = "setup.invalid.variant";
/** "SKU, ukuran, warna": exactly three non-empty parts separated by commas. */
export function parseVariant(text: string): SetupParse {
  const parts = text.split(",").map(squash);
  if (parts.length !== 3 || parts.some((p) => !p || [...p].length > 60 || /\p{Cc}/u.test(p))) return { ok: false, reasonKey: REASON };
  return { ok: true, value: { sku: parts[0], size: parts[1], colour: parts[2] } };
}
export const retailSetup: PackSetupFragment = {
  catalogKey: "products",
  threshold: { field: { id: "thresholds.lowStock", kind: "count" }, key: "lowStock" },
  catalogFields: [
    { id: "catalog.name", kind: "text" },
    { id: "catalog.variant", kind: "custom", parse: parseVariant, paths: ["sku", "size", "colour"] },
    { id: "catalog.price", kind: "money" },
  ],
  entry: (i) => ({ name: i.name, variants: [{ ...(i.variant as object), price: i.price }] }),
  templates: {
    supplierFollowUp: "Halo {supplier}, kami menindaklanjuti pesanan {poReference}: {item} sebanyak {quantity}. Mohon konfirmasi jadwal pengiriman. Terima kasih.",
  },
};
