import { registerBriefingSection, sectionsForPack } from "@/server/routines/registry";
import { fill, registerSectionRenderer } from "@/server/briefings/render";
import { translate } from "@/i18n/strings";
import { LOW_STOCK_TASK_KIND, STALE_PO_TASK_KIND, STOCK_AGENT, queryStalePurchaseOrders } from "./stock-routine";
/**
 * The Retail briefing section "current stock flags" (task 12.6, requirements 8.2 and 9.3, amendment #21).
 * Facts are read from records, never from a model: the variants at or below the tenant's Playbook
 * low-stock threshold, and the stale purchase orders (follow-up candidates). Rendering is the
 * deterministic, bilingual template below. The section is registered for the `retail` pack only.
 */
export const RETAIL_STOCK_SECTION_ID = "retail.stock_flags";
interface LowRow {
  id: string;
  sku: string;
  size_label: string;
  colour: string | null;
  stock_qty: number;
  product_name: string;
}
interface OpenTask {
  id: string;
  ref: string;
}
export function registerRetailBriefingSection(): void {
  if (sectionsForPack("retail").some((x) => x.id === RETAIL_STOCK_SECTION_ID)) return;
  registerBriefingSection({
    id: RETAIL_STOCK_SECTION_ID,
    pack: "retail",
    order: 100,
    async collect(tx, ctx) {
      const threshold = ctx.playbook.thresholds.lowStock;
      const low =
        typeof threshold === "number"
          ? await tx.query<LowRow>(
              `select v.id, v.sku, v.size_label, v.colour, v.stock_qty, p.name as product_name
                 from variants v join products p on p.id = v.product_id and p.tenant_id = v.tenant_id
                where v.stock_qty <= $1 order by v.stock_qty, v.sku`,
              [threshold],
            )
          : [];
      const stale = await queryStalePurchaseOrders(tx, ctx.scheduleDate, ctx.timezone);
      const open = await tx.query<OpenTask & { kind: string }>(
        `select id, payload->>'kind' as kind, coalesce(payload->>'variant_id', payload->>'purchase_order_id') as ref from tasks
          where agent = $1 and origin = 'routine' and payload->>'kind' in ($2, $3) and status not in ('done', 'rejected', 'expired')`,
        [STOCK_AGENT, LOW_STOCK_TASK_KIND, STALE_PO_TASK_KIND],
      );
      const taskFor = (kind: string, ref: string) => open.find((t) => t.kind === kind && t.ref === ref)?.id ?? null;
      const outstanding = stale.length
        ? await tx.query<{ po_id: string; n: number }>(
            "select po_id, sum(qty_ordered - qty_received)::int as n from po_lines where po_id = any($1::uuid[]) and qty_received < qty_ordered group by po_id",
            [stale.map((p) => p.id)],
          )
        : [];
      return {
        threshold: typeof threshold === "number" ? threshold : null,
        low: low.map((v) => ({
          sku: v.sku,
          product: v.product_name,
          size: v.size_label,
          colour: v.colour ?? "",
          quantity: v.stock_qty,
          task_id: taskFor(LOW_STOCK_TASK_KIND, v.id),
        })),
        stale: stale.map((p) => ({
          reference: p.reference,
          supplier: p.supplier_name,
          age_days: p.age_days,
          outstanding: outstanding.find((o) => o.po_id === p.id)?.n ?? 0,
          task_id: taskFor(STALE_PO_TASK_KIND, p.id),
        })),
      };
    },
  });
  registerSectionRenderer(RETAIL_STOCK_SECTION_ID, (facts, { lang }) => {
    const f = (typeof facts === "object" && facts !== null ? facts : {}) as {
      threshold?: number | null;
      low?: { sku: string; product: string; size: string; colour: string; quantity: number; task_id: string | null }[];
      stale?: { reference: string; supplier: string; age_days: number; outstanding: number; task_id: string | null }[];
    };
    const low = Array.isArray(f.low) ? f.low : [];
    const stale = Array.isArray(f.stale) ? f.stale : [];
    const t = (k: Parameters<typeof translate>[1]) => translate(lang, k);
    return {
      heading: t("briefings.section.retailStock"),
      summary:
        low.length + stale.length === 0
          ? t("briefings.retailStock.none")
          : fill(t("briefings.retailStock.summary"), { low: low.length, threshold: f.threshold ?? 0, stale: stale.length }),
      items: [
        ...low.map((v) => ({
          taskId: v.task_id ?? undefined,
          text: fill(t("briefings.retailStock.low"), { product: v.product, size: v.size, colour: v.colour, sku: v.sku, qty: v.quantity }).replace(/\s{2,}/g, " "),
        })),
        ...stale.map((p) => ({
          taskId: p.task_id ?? undefined,
          text: fill(t("briefings.retailStock.stale"), { reference: p.reference, supplier: p.supplier, days: p.age_days, outstanding: p.outstanding }),
        })),
      ],
    };
  });
}
