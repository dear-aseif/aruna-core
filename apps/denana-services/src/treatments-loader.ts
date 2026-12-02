import type { TenantTx } from "@/server/dal";
import type { ServicesCatalog } from "./pack";
/**
 * Treatments loader (task 13.1, founder decision E; design §2.2 "activation seeds the tenant's records",
 * amendment #22). Loads the Playbook catalog into `treatments`.
 *
 * Insert-if-missing: identity is (tenant, treatment name, case-insensitive). An existing treatment is
 * left exactly as it is, so a re-run inserts nothing, never overwrites an owner-edited record, and
 * writes no audit entry. A run that inserts writes one `services.catalog_loaded` audit entry in the
 * same transaction. Runs on the caller's DAL transaction.
 */
export const TREATMENTS_LOADED_AUDIT_TYPE = "services.catalog_loaded";
export interface TreatmentsLoadResult {
  treatmentsInserted: number;
  treatmentsExisting: number;
}
export async function loadTreatments(tx: TenantTx, catalog: ServicesCatalog): Promise<TreatmentsLoadResult> {
  // Serialize loaders for this tenant so two concurrent runs insert each treatment once.
  await tx.query("select pg_advisory_xact_lock(hashtextextended('aruna.services.catalog.' || $1::text, 0))", [tx.tenantId]);
  const result: TreatmentsLoadResult = { treatmentsInserted: 0, treatmentsExisting: 0 };
  const inserted: string[] = [];
  for (const t of catalog.treatments) {
    const row = await tx.maybeOne<{ id: string }>(
      `insert into treatments (tenant_id, name, duration_minutes, price) values ($1, $2, $3, $4)
       on conflict (tenant_id, lower(name)) do nothing returning id`,
      [tx.tenantId, t.name, t.durationMinutes, t.price],
    );
    if (row) {
      result.treatmentsInserted++;
      inserted.push(t.name);
    } else {
      result.treatmentsExisting++;
    }
  }
  if (result.treatmentsInserted) {
    await tx.audit(TREATMENTS_LOADED_AUDIT_TYPE, {
      treatments_inserted: result.treatmentsInserted,
      treatments_existing: result.treatmentsExisting,
      names: inserted,
    });
  }
  return result;
}
