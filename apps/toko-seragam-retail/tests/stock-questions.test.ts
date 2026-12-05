import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "@/server/packs"; // the composition point registers each pack's question intents (task 16.4)
import { createModelGateway } from "@/server/gateway";
import { closeAllPools } from "@/server/db";
import { withTenant } from "@/server/dal";
import type { GatewayFactory } from "@/server/chat";
import { questionIntentsForPack } from "@/server/questions/registry";
import { setUiLanguage } from "@/server/settings";
import { createFakeAdapter } from "../../../tests/support/fake-adapter";
import { BSP, BSP_DEFAULT_STOCK, ask, commandCountOf, seedQuestionShop, taskCountOf, type BspSize, type QuestionTenant } from "../../../tests/support/question-fixtures";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 16.2 (design §2.6 amendment #9, R1-R4, R7; Decisions A and B): Retail question intents
// stock_lookup, stock_low and price_lookup. Written BEFORE the implementation (16.3 core, 16.4 intents):
// these tests are expected to fail until then. Real database, synthetic tenants, fake provider adapter.
//
// Contract assumptions the implementation must meet (flagged in the 16.2 report):
//   - `questionIntentsForPack("retail")` lists the intents by id; `recognize(text)` is non-null when it recognizes.
//   - Recognizers are mutually exclusive: a sentence is recognized by exactly one intent of its pack.
//   - Item matching is exact SKU first, then catalog-vocabulary tokens. Tokens that are NOT in the tenant's catalog
//     vocabulary (product names, SKUs, colour/sleeve/size attributes) are ignored, never a reason to fail the match
//     (so "baju seragam putih LP" still finds white products when the catalog only says "Kemeja SD Putih").
//     Only in-vocabulary tokens decide; several matching products give a per-product/variant listing.
//   - Answers list one line per variant carrying the size and the quantity; they do not assert exact wording.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });

const retailIntents = () => questionIntentsForPack("retail");
const recognizedBy = (text: string) => retailIntents().filter((i) => i.recognize(text) !== null).map((i) => i.id);

const TRIGGER = "cek stock baju seragam putih LP hari ini tinggal berapa bro?";

describe("Retail question intents are registered, pack-scoped", () => {
  it("the Retail pack registers exactly stock_lookup, stock_low and price_lookup", () => {
    expect(retailIntents().map((i) => i.id).sort()).toEqual(["price_lookup", "stock_lookup", "stock_low"]);
    expect(retailIntents().every((i) => i.pack === "retail")).toBe(true);
  });
});

describe("recognizers (Indonesian and English, deterministic, no model)", () => {
  const POSITIVE: [intent: string, lang: string, text: string][] = [
    ["stock_lookup", "id", TRIGGER],
    ["stock_lookup", "id", "stok kemeja SD putih ukuran L berapa?"],
    ["stock_lookup", "id", "sisa stok KSD-PTH-L"],
    ["stock_lookup", "id", "cek stok celana SMP biru"],
    ["stock_lookup", "en", "how many white SMP shirts are in stock?"],
    ["stock_lookup", "en", "check the stock of KSD-PTH-L"],
    ["stock_lookup", "en", "what is the stock for Kemeja SD Putih?"],
    ["stock_low", "id", "stok apa saja yang menipis?"],
    ["stock_low", "id", "barang apa yang stoknya hampir habis?"],
    ["stock_low", "en", "which items are low on stock?"],
    ["stock_low", "en", "what is running low?"],
    ["stock_low", "en", "show low stock items"],
    ["price_lookup", "id", "berapa harga kemeja SD putih ukuran M?"],
    ["price_lookup", "id", "harga KSD-PTH-M berapa"],
    ["price_lookup", "en", "how much is the white SMP shirt?"],
    ["price_lookup", "en", "what is the price of KSD-PTH-M?"],
  ];
  it.each(POSITIVE)("%s (%s): %s", (intent, _lang, text) => {
    expect(recognizedBy(text)).toEqual([intent]);
  });
  it("the trigger sentence is a stock_lookup, whatever its sentence form (Decision B), upper or lower case", () => {
    expect(recognizedBy(TRIGGER)).toEqual(["stock_lookup"]);
    expect(recognizedBy(TRIGGER.toUpperCase())).toEqual(["stock_lookup"]);
    expect(recognizedBy(TRIGGER.replace("?", ""))).toEqual(["stock_lookup"]); // no question mark: still a lookup
  });
  it.each([
    "Kirim tindak lanjut ke pemasok seragam",
    "Draft a follow-up to the supplier about the white shirts",
    "Terima barang pesanan PO-0001",
    "Apa yang menunggu persetujuan saya?",
    "Berapa tugas yang selesai?",
    "What is the Stock agent doing?", // pinned: an agent_activity question for the core, never a stock lookup
    "Confirm the booking for Sari tomorrow at 10:00",
    "Kapan matahari terbit di Bima?",
  ])("is not recognized (stays a command, or a Maestro question): %s", (text) => {
    expect(recognizedBy(text)).toEqual([]);
  });
  it("is deterministic: the same text gives the same result", () => {
    for (const i of retailIntents()) expect(JSON.stringify(i.recognize(TRIGGER))).toBe(JSON.stringify(i.recognize(TRIGGER)));
  });
});

// ---- answers composed from seed facts, through the real chat service ----
const run = randomBytes(4).toString("hex");
const A = randomUUID(); // L = 27 (and the English tenant)
const B = randomUUID(); // other quantities, Indonesian
const B_STOCK: Record<BspSize, number> = { S: 1, M: 2, L: 5, XL: 9 };
let shopA: QuestionTenant;
let shopB: QuestionTenant;
const fake = createFakeAdapter({ kind: "success", text: JSON.stringify({ action_type: "chat.test.draft", fields: { item: "x" } }) });
let factoryCalls = 0;
const gatewayFor: GatewayFactory = async () => {
  factoryCalls++;
  return createModelGateway(fake);
};
const qtyRe = (n: number) => new RegExp(`(?<![\\d.])${n}(?![\\d])`);
const sizeRe = (size: string) => new RegExp(`(?<![A-Za-z0-9])${size}(?![A-Za-z0-9])`);
const lines = (text: string) => text.split("\n");
/** A line states this variant: it names the SKU or the product, the size, and the quantity. */
const mentions = (text: string, size: BspSize, qty: number) =>
  lines(text).some((l) => (l.includes(BSP.skus[size]) || l.toLowerCase().includes(BSP.name.toLowerCase())) && sizeRe(size).test(l) && qtyRe(qty).test(l));
const variantLines = (text: string, size: BspSize) => lines(text).filter((l) => (l.includes(BSP.skus[size]) || l.toLowerCase().includes(BSP.name.toLowerCase())) && sizeRe(size).test(l));

beforeAll(async () => {
  shopA = await seedQuestionShop({ tenantId: A, run, label: "a" });
  shopB = await seedQuestionShop({ tenantId: B, run, label: "b", bspStock: B_STOCK });
  await withTenant(shopB.caller, (tx) => setUiLanguage(tx, "id"));
}, 240_000);
afterAll(async () => {
  await closeAllPools();
});

describe("stock_lookup answers", () => {
  it.each([
    ["Maestro thread", "maestro"],
    ["Stock specialist thread", "stock"],
  ])("the trigger sentence in the %s: per-size listing with L = 27, same thread, zero tasks, no model call", async (_n, agent) => {
    const tasks = await taskCountOf(shopA.caller);
    const commands = await commandCountOf(shopA.caller);
    const modelCalls = fake.calls.length;
    const factory = factoryCalls;
    const { result, asked, reply, messages } = await ask(shopA, agent, TRIGGER, gatewayFor);
    expect(result).toMatchObject({ route: "question", task: null });
    for (const size of Object.keys(BSP.skus) as BspSize[]) {
      expect(mentions(reply.body, size, BSP_DEFAULT_STOCK[size]), `size ${size}`).toBe(true);
      expect(variantLines(reply.body, size), `one line for size ${size}`).toHaveLength(1);
    }
    expect(mentions(reply.body, "L", 27)).toBe(true);
    // "putih" is in the vocabulary of the seeded white Kemeja too: a multi-product listing (KSD-PTH-L = 3 seeded)
    expect(lines(reply.body).some((l) => /KSD-PTH-L|Kemeja SD Putih/.test(l) && qtyRe(3).test(l))).toBe(true);
    // recorded as messages of the thread the question was asked in; the owner message carries no task
    expect(messages.slice(-2).map((m) => m.sender)).toEqual(["owner", "agent"]);
    expect(asked.body).toBe(TRIGGER);
    expect(asked.taskId).toBeNull();
    expect(reply.taskId).toBeNull();
    // a specialist thread names its own agent (listMessagesTx); the Maestro thread names the assistant
    expect(reply.senderName).toBe(agent === "maestro" ? "Aruna" : "Stock");
    // R7 / R4: no task, no command audit entry, no model call, not even a gateway built
    expect(await taskCountOf(shopA.caller)).toBe(tasks);
    expect(await commandCountOf(shopA.caller)).toBe(commands);
    expect(fake.calls.length).toBe(modelCalls);
    expect(factoryCalls).toBe(factory);
  });
  it("exact SKU first: one variant, one line", async () => {
    const { result, reply } = await ask(shopA, "maestro", `stok ${BSP.skus.L} berapa?`, gatewayFor);
    expect(result.task).toBeNull();
    expect(mentions(reply.body, "L", 27)).toBe(true);
    for (const other of ["S", "M", "XL"] as const) expect(mentions(reply.body, other, BSP_DEFAULT_STOCK[other]), `not size ${other}`).toBe(false);
    expect(reply.body).not.toContain("KSD-PTH");
  });
  it("a seeded SKU answers from its seeded count (KSD-PTH-L = 3), English question", async () => {
    const { result, reply } = await ask(shopA, "maestro", "check the stock of KSD-PTH-L", gatewayFor);
    expect(result.task).toBeNull();
    expect(lines(reply.body).some((l) => /KSD-PTH-L|Kemeja SD Putih/.test(l) && qtyRe(3).test(l))).toBe(true);
    expect(reply.body).not.toContain(BSP.skus.L);
  });
  it("several variants match: one line per variant, each with its own quantity", async () => {
    const { result, reply } = await ask(shopA, "stock", "how many Baju Seragam Putih LP do we have in stock?", gatewayFor);
    expect(result.task).toBeNull();
    for (const size of Object.keys(BSP.skus) as BspSize[]) expect(variantLines(reply.body, size)).toHaveLength(1);
    expect(mentions(reply.body, "S", 12)).toBe(true);
    expect(mentions(reply.body, "M", 8)).toBe(true);
    expect(mentions(reply.body, "XL", 3)).toBe(true);
  });
  it.each([
    "cek stok putih LP",
    "bro baju seragam putih LP hari ini tinggal berapa",
    "STOK SERAGAM PUTIH lp BERAPA",
  ])("tokens outside the catalog vocabulary are ignored; the same items are found: %s", async (text) => {
    const { result, reply } = await ask(shopA, "maestro", text, gatewayFor);
    expect(result.task).toBeNull();
    for (const size of Object.keys(BSP.skus) as BspSize[]) expect(mentions(reply.body, size, BSP_DEFAULT_STOCK[size]), `size ${size}`).toBe(true);
  });
  it("a filler word that is not in the catalog does not break a match: 'bro' and 'hari ini tinggal berapa' around a SKU", async () => {
    const { result, reply } = await ask(shopA, "maestro", `bro stok ${BSP.skus.L} hari ini tinggal berapa`, gatewayFor);
    expect(result.task).toBeNull();
    expect(mentions(reply.body, "L", 27)).toBe(true);
  });
  it("only the in-vocabulary token decides: 'kemeja SD putih' matches the seeded white Kemeja, and BSP only through 'putih'", async () => {
    const { reply } = await ask(shopA, "maestro", "stok kemeja SD putih tinggal berapa?", gatewayFor);
    expect(lines(reply.body).some((l) => /KSD-PTH-L|Kemeja SD Putih/.test(l) && qtyRe(3).test(l))).toBe(true);
  });
  it("a query whose tokens are all outside the vocabulary is not found: no stock figures", async () => {
    const tasks = await taskCountOf(shopA.caller);
    const { result, reply } = await ask(shopA, "maestro", "cek stok jaket parasut hijau hari ini bro", gatewayFor);
    expect(result.task).toBeNull();
    expect(reply.body.trim().length).toBeGreaterThan(0);
    expect(reply.body).not.toMatch(/KSD-|CSD-|KSMP-|CSMP-|RSMA-|BSP-/);
    expect(await taskCountOf(shopA.caller)).toBe(tasks);
  });
  it("no match: a not-found answer, no task, no invented quantity", async () => {
    const tasks = await taskCountOf(shopA.caller);
    const { result, reply } = await ask(shopA, "maestro", "stok jaket parasut hijau berapa?", gatewayFor);
    expect(result.task).toBeNull();
    expect(reply.sender).toBe("agent");
    expect(reply.body.trim().length).toBeGreaterThan(0);
    expect(reply.body).not.toMatch(/KSD-|CSD-|KSMP-|CSMP-|RSMA-|BSP-/);
    expect(await taskCountOf(shopA.caller)).toBe(tasks);
  });
  it("the answer follows the tenant's ui_language and keeps the same facts", async () => {
    const en = (await ask(shopA, "maestro", TRIGGER, gatewayFor)).reply.body;
    await withTenant(shopA.caller, (tx) => setUiLanguage(tx, "id"));
    const id = (await ask(shopA, "maestro", TRIGGER, gatewayFor)).reply.body;
    await withTenant(shopA.caller, (tx) => setUiLanguage(tx, "en"));
    expect(id).not.toBe(en);
    expect(mentions(id, "L", 27)).toBe(true);
    expect(mentions(en, "L", 27)).toBe(true);
  });
  it("a live change is visible on the next question (no cache): the owner edit shows up", async () => {
    const { setStockForOwner } = await import("../src/owner");
    const { loadStock } = await import("../src/owner");
    const stock = await loadStock(shopA.token);
    const v = stock.rows.find((r) => r.sku === BSP.skus.M)!;
    await setStockForOwner(shopA.token, v.variantId, 20);
    try {
      expect(mentions((await ask(shopA, "maestro", TRIGGER, gatewayFor)).reply.body, "M", 20)).toBe(true);
    } finally {
      await setStockForOwner(shopA.token, v.variantId, BSP_DEFAULT_STOCK.M);
    }
  });
});

describe("stock_low answers", () => {
  it("lists the variants at or below the Playbook threshold (5) and no others, from stock facts", async () => {
    const tasks = await taskCountOf(shopA.caller);
    const { result, reply } = await ask(shopA, "maestro", "which items are low on stock?", gatewayFor);
    expect(result).toMatchObject({ route: "question", task: null });
    const has = (re: RegExp, qty: number) => lines(reply.body).some((l) => re.test(l) && qtyRe(qty).test(l));
    // at or below 5 (seed): KSD-PTH-L 3, CSD-MRH-S 5, CSD-MRH-L 2, KSMP-PTH-L 4, KSMP-PTH-XL 1, CSMP-BRU-XL 2, RSMA-ABU-L 5; fixture BSP XL 3
    expect(has(/KSD-PTH-L|Kemeja SD Putih/, 3)).toBe(true);
    expect(has(/CSD-MRH-L|Celana SD Merah/, 2)).toBe(true);
    expect(has(/KSMP-PTH-XL|Kemeja SMP Putih/, 1)).toBe(true);
    expect(has(/RSMA-ABU-L|Rok SMA/, 5)).toBe(true);
    expect(mentions(reply.body, "XL", 3)).toBe(true);
    // above the threshold: not listed
    expect(mentions(reply.body, "L", 27)).toBe(false);
    expect(lines(reply.body).some((l) => /CSD-MRH-M|Celana SD Merah/.test(l) && qtyRe(14).test(l))).toBe(false);
    expect(await taskCountOf(shopA.caller)).toBe(tasks);
  });
  it("Indonesian question, Indonesian tenant: answered from the same facts", async () => {
    const { result, reply } = await ask(shopB, "stock", "stok apa saja yang menipis?", gatewayFor);
    expect(result.task).toBeNull();
    expect(mentions(reply.body, "S", 1)).toBe(true); // B: S = 1, M = 2, L = 5, XL = 9 -> S, M and L are at or below 5
    expect(mentions(reply.body, "M", 2)).toBe(true);
    expect(mentions(reply.body, "L", 5)).toBe(true);
    expect(mentions(reply.body, "XL", 9)).toBe(false);
  });
});

describe("price_lookup answers", () => {
  it("answers the price from the Playbook catalog, per variant, whole currency units", async () => {
    const tasks = await taskCountOf(shopA.caller);
    const { result, reply } = await ask(shopA, "maestro", "what is the price of Baju Seragam Putih LP?", gatewayFor);
    expect(result).toMatchObject({ route: "question", task: null });
    for (const size of Object.keys(BSP.skus) as BspSize[]) {
      const price = BSP.prices[size];
      const grouped = new RegExp(`${String(price).replace(/(\d)(?=(\d{3})+$)/g, "$1[.,]?")}`);
      expect(variantLines(reply.body, size).some((l) => grouped.test(l)), `price of ${size}`).toBe(true);
    }
    expect(await taskCountOf(shopA.caller)).toBe(tasks);
  });
  it("SKU-exact price: one line", async () => {
    const { reply } = await ask(shopA, "stock", "harga KSD-PTH-M berapa", gatewayFor);
    expect(/58[.,]?000/.test(reply.body)).toBe(true);
    expect(/55[.,]?000/.test(reply.body)).toBe(false); // KSD-PTH-S is not part of the answer
  });
  it("no match: a not-found answer, no task", async () => {
    const tasks = await taskCountOf(shopA.caller);
    const { result } = await ask(shopA, "maestro", "berapa harga jaket parasut hijau?", gatewayFor);
    expect(result.task).toBeNull();
    expect(await taskCountOf(shopA.caller)).toBe(tasks);
  });
});

describe("tenant isolation of answers", () => {
  it("each shop is answered from its own stock only", async () => {
    const a = (await ask(shopA, "maestro", TRIGGER, gatewayFor)).reply.body;
    const b = (await ask(shopB, "maestro", TRIGGER, gatewayFor)).reply.body;
    for (const size of Object.keys(BSP.skus) as BspSize[]) {
      expect(mentions(a, size, BSP_DEFAULT_STOCK[size]), `A ${size}`).toBe(true);
      expect(mentions(b, size, B_STOCK[size]), `B ${size}`).toBe(true);
    }
    expect(mentions(a, "L", 5)).toBe(false);
    expect(mentions(b, "L", 27)).toBe(false);
    expect(mentions(b, "XL", 3)).toBe(false);
  });
  it("answers never create or touch the other tenant's tasks", async () => {
    const tasksB = await taskCountOf(shopB.caller);
    await ask(shopA, "maestro", TRIGGER, gatewayFor);
    expect(await taskCountOf(shopB.caller)).toBe(tasksB);
  });
});
