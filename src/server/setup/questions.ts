import { listPackIds } from "../packs";
/**
 * MINIMAL INTERNAL QUESTION SOURCE (task 18.2). Design S7 puts the field declarations, the catalog item
 * schema and the bilingual questions in the pack's setup fragment, a new additive field on pack
 * registration. That is task 18.3. Until then this table is the only place the flow learns, per pack,
 * which questions follow the shared profile questions, which threshold it asks, how the catalog item
 * is made of fields, and which code-filled templates the Playbook needs (the owner is never asked
 * for those). Task 18.3 moves all of it into the pack fragments (apps/*) and deletes this file; the
 * machine in machine.ts reads it only through `setupSource`.
 *
 * Question TEXT is not here: it lives in the strings table (src/i18n/strings.ts, keys `setup.q.<id>`).
 */
export type CatalogFieldKind = "text" | "money" | "minutes" | "variant";
export interface CatalogField {
  /** Question id, `catalog.<field>`. */
  id: string;
  kind: CatalogFieldKind;
}
export interface PackSetupSource {
  /** Stored as `business.type` (code-filled, not asked). */
  businessType: string;
  /** Pack threshold asked after the assistant name, if any: the question id and the Playbook key. */
  threshold?: { id: string; key: string };
  /** The catalog item's fields in the order they are asked. */
  catalogFields: readonly CatalogField[];
  /** Key of the catalog list in the Playbook (`catalog.<key>`). */
  catalogKey: string;
  /** Turn one collected item (field suffix to value; `variant` stays an object) into the Playbook catalog entry. */
  entry: (item: Record<string, unknown>) => Record<string, unknown>;
  /** Templates the pack's Playbook fragment requires, filled by code and never asked. */
  templates: Record<string, string>;
}
/** The questions every pack shares, in order (design S2: business profile, hours, assistant name). */
export const COMMON_QUESTIONS = ["pack", "business.name", "business.timezone", "hours", "assistantName"] as const;
const SOURCES: Record<string, PackSetupSource> = {
  services: {
    businessType: "services",
    catalogKey: "treatments",
    entry: (i) => ({ name: i.name, price: i.price, durationMinutes: i.durationMinutes }),
    catalogFields: [
      { id: "catalog.name", kind: "text" },
      { id: "catalog.price", kind: "money" },
      { id: "catalog.durationMinutes", kind: "minutes" },
    ],
    templates: {
      bookingConfirmation: "Halo {customer}, booking {treatment} pada {slot} sudah dikonfirmasi. Terima kasih.",
    },
  },
  retail: {
    businessType: "retail",
    catalogKey: "products",
    entry: (i) => ({ name: i.name, variants: [{ ...(i.variant as object), price: i.price }] }),
    threshold: { id: "thresholds.lowStock", key: "lowStock" },
    catalogFields: [
      { id: "catalog.name", kind: "text" },
      { id: "catalog.variant", kind: "variant" },
      { id: "catalog.price", kind: "money" },
    ],
    templates: {
      supplierFollowUp: "Halo {supplier}, kami menindaklanjuti pesanan {poReference}: {item} sebanyak {quantity}. Mohon konfirmasi jadwal pengiriman. Terima kasih.",
    },
  },
};
/** The setup source of a pack that is both registered and described here; null otherwise (only registered packs can be picked, S9). */
export function setupSource(packId: unknown): PackSetupSource | null {
  if (typeof packId !== "string" || !listPackIds().includes(packId)) return null;
  return SOURCES[packId] ?? null;
}
/** The packs the flow offers: registered AND described. */
export function setupPackIds(): string[] {
  return listPackIds().filter((id) => SOURCES[id]);
}
