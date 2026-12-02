/** Whole-rupiah price with a thousands separator. Deterministic (no ICU), so server and client render identically. */
export function formatPrice(amount: number): string {
  return `Rp ${String(amount).replace(/\B(?=(\d{3})+(?!\d))/g, ".")}`;
}
