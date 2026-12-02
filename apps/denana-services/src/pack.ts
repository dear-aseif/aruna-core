import { z } from "zod";
import type { PackDefinition } from "@/server/packs/registry";
import type { ExportEntity } from "@/server/exports/registry";
/** Services Pack Playbook fragment: treatment catalog (duration, price) and confirmation template. Opening hours are a core field. */
const treatment = z.strictObject({
  name: z.string().trim().min(1),
  durationMinutes: z.number().int().positive(),
  /** Whole currency units. */
  price: z.number().int().nonnegative(),
});
const catalog = z
  .strictObject({ treatments: z.array(treatment).min(1) })
  .superRefine((c, ctx) => {
    const seen = new Set<string>();
    c.treatments.forEach((t, i) => {
      const key = t.name.toLowerCase();
      if (seen.has(key)) ctx.addIssue({ code: "custom", path: ["treatments", i, "name"], message: "duplicate treatment name" });
      seen.add(key);
    });
  });
export type ServicesCatalog = z.infer<typeof catalog>;
/**
 * The Services pack registers one screen, Bookings. Treatments are Playbook configuration, not a
 * pack screen (pack checklist item vii).
 */
export const servicesPack: PackDefinition = {
  id: "services",
  label: "Services Pack",
  screens: [{ id: "bookings", label: "Bookings" }],
  fragment: {
    catalog,
    thresholds: {},
    templates: { bookingConfirmation: z.string().trim().min(1) },
  },
};
/** The pack's tenant-scoped tables for the owner export (task 10.3, design §2.9). Columns are explicit (no `select *`). */
export const servicesExportEntities: readonly ExportEntity[] = [
  {
    name: "treatments",
    table: "treatments",
    columns: ["id", "tenant_id", "name", "duration_minutes", "price", "created_at", "updated_at"],
    orderBy: ["created_at", "id"],
    owner: "services",
  },
  {
    name: "bookings",
    table: "bookings",
    columns: ["id", "tenant_id", "customer_name", "treatment_id", "starts_at", "ends_at", "status", "reject_reason", "task_id", "created_at", "updated_at"],
    orderBy: ["created_at", "id"],
    owner: "services",
  },
];
