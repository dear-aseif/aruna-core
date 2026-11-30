import type { Language } from "@/i18n/strings";
/** Whole-rupiah price with a language-specific thousands separator. Deterministic (no ICU), so server and client render identically. */
export function formatPrice(amount: number, lang: Language): string {
  return `Rp ${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, lang === "id" ? "." : ",")}`;
}
