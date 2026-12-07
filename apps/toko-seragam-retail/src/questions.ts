import { getActivePlaybook } from "@/server/playbook";
import { fill } from "@/server/briefings/render";
import { questionIntentsForPack, registerQuestionIntent, type QuestionContext } from "@/server/questions/registry";
import type { TenantTx } from "@/server/dal";
import { translate, type Language, type StringKey } from "@/i18n/strings";
import { readStockFacts, type StockFact } from "./stock-service";

/**
 * The Retail question intents (task 16.4, design §2.6 amendment #9): stock_lookup, stock_low and
 * price_lookup. Recognition is pure and deterministic (keywords, Indonesian and English, no model).
 * Answers are composed from facts: stock only through `readStockFacts` (the stock service), prices
 * from the tenant's Playbook catalog, the low-stock level from the Playbook thresholds. Nothing is
 * written and no task is created.
 *
 * Item matching (R3): an exact SKU in the message wins and answers with that one variant. Otherwise
 * the message's words are compared with the tenant's catalog vocabulary (product name words and
 * colour words). Words outside the vocabulary ("bro", "hari ini", "tinggal") are ignored. A variant
 * matches when it shares at least one vocabulary word with the message, best match first; a size
 * word (S, M, L, XL) in the message narrows the list to that size when any matched variant has it.
 * No match gives the not-found answer.
 */
export const RETAIL_PACK = "retail";

interface Query {
  text: string;
}

const STOCK_WORD = /(?<![\p{L}\p{N}])(stok|stock|persediaan|inventory|inventori|tersisa|sisa|tinggal\s+berapa)(?![\p{L}\p{N}])/u;
const LOW_WORD = /menipis|hampir\s+habis|running\s+low|running\s+out|low[\s-]+(on\s+)?stock|stock\s+(is\s+)?low|stok\s+(rendah|sedikit)|stoknya\s+(rendah|sedikit)|nearly\s+out/u;
const PRICE_WORD = /(?<![\p{L}\p{N}])(harga|price|prices|how\s+much|cost)(?![\p{L}\p{N}])/u;
// "agent" questions belong to the core Maestro answers; commands start with an action verb.
const AGENT_WORD = /(?<![\p{L}\p{N}])(agent|agents|agen)(?![\p{L}\p{N}])/u;
const COMMAND_START = /^\s*(kirim|buat|bikin|draft|terima|ubah|ganti|tambah|kurangi|update|set|send|create|make|receive|add|change|order|pesan|tulis|write|confirm|konfirmasi)(?![\p{L}\p{N}])/u;

function norm(text: string): string {
  return text.toLowerCase().replace(/['’]/g, "");
}
function eligible(text: string): string | null {
  const t = norm(text);
  if (AGENT_WORD.test(t) || COMMAND_START.test(t)) return null;
  return t;
}
export function recognizeStockLow(text: string): Query | null {
  const t = eligible(text);
  return t !== null && LOW_WORD.test(t) ? { text } : null;
}
export function recognizePriceLookup(text: string): Query | null {
  const t = eligible(text);
  return t !== null && PRICE_WORD.test(t) && !STOCK_WORD.test(t) && !LOW_WORD.test(t) ? { text } : null;
}
export function recognizeStockLookup(text: string): Query | null {
  const t = eligible(text);
  return t !== null && STOCK_WORD.test(t) && !LOW_WORD.test(t) && !PRICE_WORD.test(t) ? { text } : null;
}

const words = (s: string): string[] => norm(s).split(/[^\p{L}\p{N}]+/u).filter(Boolean);
const t = (lang: Language, key: string, values: Record<string, string | number> = {}) => fill(translate(lang, key as StringKey), values);

export interface Catalog {
  facts: StockFact[];
  price: Map<string, number | null>;
  order: Map<string, number>;
  threshold: number | null;
}
async function loadCatalog(tx: TenantTx): Promise<Catalog> {
  const [facts, playbook] = await Promise.all([readStockFacts(tx), getActivePlaybook(tx)]);
  const price = new Map<string, number | null>();
  const order = new Map<string, number>();
  const products = (playbook.catalog as { products?: unknown } | null)?.products;
  if (Array.isArray(products))
    for (const p of products)
      for (const v of Array.isArray(p?.variants) ? p.variants : [])
        if (typeof v?.sku === "string") {
          order.set(v.sku.toLowerCase(), order.size);
          price.set(v.sku.toLowerCase(), typeof v.price === "number" ? v.price : null);
        }
  const threshold = typeof playbook.thresholds.lowStock === "number" ? playbook.thresholds.lowStock : null;
  return { facts, price, order, threshold };
}
const rank = (c: Catalog, f: StockFact) => c.order.get(f.sku.toLowerCase()) ?? Number.MAX_SAFE_INTEGER;
const byCatalog = (c: Catalog) => (a: StockFact, b: StockFact) => rank(c, a) - rank(c, b) || a.sku.localeCompare(b.sku);

/** The variants a message asks about (R3). Empty: nothing matched. */
export function matchVariants(question: string, c: Catalog): StockFact[] {
  const tokens = question.split(/[\s,;:!?()"]+/).map((x) => x.replace(/^[.'’]+|[.'’]+$/g, "").toLowerCase()).filter(Boolean);
  const exact = c.facts.filter((f) => tokens.includes(f.sku.toLowerCase()));
  if (exact.length > 0) return exact.sort(byCatalog(c));
  const asked = new Set(words(question));
  const sizes = new Set(c.facts.map((f) => f.size.toLowerCase()));
  const scored = c.facts
    .map((f) => {
      const vocab = new Set([...words(f.productName), ...words(f.colour ?? "")].filter((w) => !sizes.has(w)));
      return { f, score: [...vocab].filter((w) => asked.has(w)).length };
    })
    .filter((x) => x.score > 0);
  if (scored.length === 0) return [];
  const askedSizes = [...asked].filter((w) => sizes.has(w));
  const narrowed = askedSizes.length > 0 ? scored.filter((x) => askedSizes.includes(x.f.size.toLowerCase())) : [];
  const pick = narrowed.length > 0 ? narrowed : scored;
  const cmp = byCatalog(c);
  return pick.sort((a, b) => b.score - a.score || cmp(a.f, b.f)).map((x) => x.f);
}

const stockLine = (lang: Language, f: StockFact) => t(lang, "questions.stock.line", { product: f.productName, size: f.size, sku: f.sku, qty: f.quantity });
const grouped = (n: number, lang: Language) => String(n).replace(/\B(?=(\d{3})+(?!\d))/g, lang === "id" ? "." : ",");

export const stockLookupIntent = {
  pack: RETAIL_PACK,
  id: "stock_lookup",
  description: { en: "How many units of a product (by size) are in stock.", id: "Berapa stok sebuah produk (per ukuran) yang ada." },
  recognize: recognizeStockLookup,
  async answer(tx: TenantTx, match: Query, ctx: QuestionContext): Promise<string> {
    const found = matchVariants(match.text, await loadCatalog(tx));
    if (found.length === 0) return translate(ctx.language, "questions.stock.notFound");
    return [translate(ctx.language, "questions.stock.header"), ...found.map((f) => stockLine(ctx.language, f))].join("\n");
  },
};

export const stockLowIntent = {
  pack: RETAIL_PACK,
  id: "stock_low",
  description: { en: "Which products are low on stock.", id: "Produk mana yang stoknya menipis." },
  recognize: recognizeStockLow,
  async answer(tx: TenantTx, _match: Query, ctx: QuestionContext): Promise<string> {
    const c = await loadCatalog(tx);
    const threshold = c.threshold;
    if (threshold === null) return t(ctx.language, "questions.stockLow.none", { threshold: "-" });
    const low = c.facts.filter((f) => f.quantity <= threshold).sort(byCatalog(c));
    if (low.length === 0) return t(ctx.language, "questions.stockLow.none", { threshold });
    return [t(ctx.language, "questions.stockLow.header", { threshold }), ...low.map((f) => stockLine(ctx.language, f))].join("\n");
  },
};

export const priceLookupIntent = {
  pack: RETAIL_PACK,
  id: "price_lookup",
  description: { en: "The selling price of a product.", id: "Harga jual sebuah produk." },
  recognize: recognizePriceLookup,
  async answer(tx: TenantTx, match: Query, ctx: QuestionContext): Promise<string> {
    const c = await loadCatalog(tx);
    const found = matchVariants(match.text, c);
    if (found.length === 0) return translate(ctx.language, "questions.price.notFound");
    const lines = found.map((f) => {
      const price = c.price.get(f.sku.toLowerCase()) ?? null;
      return price === null
        ? t(ctx.language, "questions.price.noPrice", { product: f.productName, size: f.size, sku: f.sku })
        : t(ctx.language, "questions.price.line", { product: f.productName, size: f.size, sku: f.sku, price: grouped(price, ctx.language) });
    });
    return [translate(ctx.language, "questions.price.header"), ...lines].join("\n");
  },
};

/** Registers the Retail intents with the question registry (idempotent). Called from the pack composition point. */
export function registerRetailQuestionIntents(): void {
  const have = new Set(questionIntentsForPack(RETAIL_PACK).map((i) => i.id));
  for (const intent of [stockLookupIntent, stockLowIntent, priceLookupIntent]) if (!have.has(intent.id)) registerQuestionIntent(intent);
}
