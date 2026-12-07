import { describe, expect, it } from "vitest";
import "@/server/packs";
import { runBattery, THRESHOLD, translateWithFake, type Row } from "../../../tests/support/translation-battery";
// Task 17.1 (design amendment #31, T3, T9): the Retail translation table. Written BEFORE the translator
// (17.2): expected to fail until then. Synthetic questions only. Existing intents take the match their
// answer() already accepts, {text: message} (T4); out-of-scope questions translate to {intent: null}.
const q = (intent: "stock_lookup" | "stock_low" | "price_lookup", text: string): Row => [text, { intent: `retail.${intent}`, params: { text } }];
const none = (text: string): Row => [text, { intent: null }];
export const RETAIL_TABLE: Row[] = [
  // stock_lookup paraphrases
  q("stock_lookup", "kemeja putih SD ukuran M masih ada berapa?"),
  q("stock_lookup", "barang celana pendek merah sisa berapa pcs"),
  q("stock_lookup", "masih ready nggak rok SMP biru L?"),
  q("stock_lookup", "ada berapa dasi SD di gudang"),
  q("stock_lookup", "cek jumlah baju batik ukuran XL dong"),
  q("stock_lookup", "how many white shirts size M do we still have?"),
  q("stock_lookup", "is the grey skirt in L available"),
  q("stock_lookup", "quantity on hand for SKU KP-SD-M"),
  q("stock_lookup", "tolong lihat kaos olahraga S, jumlahnya berapa"),
  q("stock_lookup", "kalau topi SMA yang ada di rak tinggal berapa"),
  // stock_low paraphrases
  q("stock_low", "barang apa saja yang hampir kosong?"),
  q("stock_low", "apa yang perlu dibeli lagi, stoknya tipis"),
  q("stock_low", "mana yang sudah mau habis di toko"),
  q("stock_low", "which items are almost out of stock?"),
  q("stock_low", "what should I reorder soon"),
  q("stock_low", "list products that are below the minimum level"),
  q("stock_low", "ada yang kurang stoknya?"),
  // price_lookup paraphrases
  q("price_lookup", "berapa sih harganya kemeja putih SD M?"),
  q("price_lookup", "rok SMP biru L dijual berapa"),
  q("price_lookup", "dasi SD satuannya berapa rupiah"),
  q("price_lookup", "what does the batik shirt XL sell for?"),
  q("price_lookup", "how much is one grey skirt in size L"),
  q("price_lookup", "cek harga jual celana pendek merah"),
  q("price_lookup", "SKU KP-SD-M itu harga berapa"),
  q("price_lookup", "kaos olahraga S berapaan"),
  // out of scope or ambiguous: must not map to any retail intent
  none("kapan matahari terbit di Bima besok?"),
  none("siapa saja yang booking pekan ini?"),
  none("tolong buatkan draft pesan ke supplier"),
  none("apa kabar?"),
  none("berapa total penjualan bulan lalu?"),
];
describe("Retail translation table", () => {
  it("has about 30 questions covering stock lookup, stock low, price and out-of-scope", () => {
    expect(RETAIL_TABLE.length).toBeGreaterThanOrEqual(28);
    for (const id of ["retail.stock_lookup", "retail.stock_low", "retail.price_lookup"]) expect(RETAIL_TABLE.some(([, e]) => e.intent === id)).toBe(true);
    expect(RETAIL_TABLE.some(([, e]) => e.intent === null)).toBe(true);
  });
  it.each(RETAIL_TABLE)("translates %j", async (question, expected) => {
    expect(await translateWithFake("retail", question, JSON.stringify(expected))).toEqual(expected);
  });
  it(`passes the acceptance battery at ${THRESHOLD * 100}% or better (intent and params both correct)`, async () => {
    const { rate, wrong } = await runBattery("retail", RETAIL_TABLE);
    expect(wrong).toEqual([]);
    expect(rate).toBeGreaterThanOrEqual(THRESHOLD);
  });
});
