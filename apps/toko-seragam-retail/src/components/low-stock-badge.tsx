"use client";
import { useT } from "@/components/i18n-provider";
/** The low-stock flag. Text plus a danger border, so it never relies on colour alone. */
export function LowStockBadge() {
  const { t } = useT();
  return (
    <span data-testid="low-stock-flag" className="rounded-control border border-danger px-snug py-tight text-caption font-semibold text-danger">
      {t("retail.stock.low")}
    </span>
  );
}
