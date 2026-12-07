import { describe, expect, it } from "vitest";
import "@/server/packs";
import { createModelGateway } from "@/server/gateway";
import { translateQuestion } from "@/server/questions/translator";
import { createFakeAdapter } from "../support/fake-adapter";
import { NO_ACCOUNTING, TENANT_ID, translateWithFake } from "../support/translation-battery";
// Task 17.1 (design amendment #31, T2, T3, T6): the translator contract, against the test-only fake adapter.
// Written BEFORE the implementation (17.2): expected to fail until then.
const ask = (pack: string, modelText: string) => translateWithFake(pack, "stok kemeja putih M tinggal berapa pak", modelText);
describe("translateQuestion: strict output validation (T3)", () => {
  it("accepts a registered intent with the match its answer() takes", async () => {
    const out = await ask("retail", JSON.stringify({ intent: "retail.stock_lookup", params: { text: "x" } }));
    expect(out).toMatchObject({ intent: "retail.stock_lookup" });
  });
  it("accepts {intent: null}", async () => {
    expect(await ask("retail", JSON.stringify({ intent: null }))).toEqual({ intent: null });
  });
  it.each([
    ["an intent that is not registered", { intent: "retail.delete_everything", params: {} }],
    ["an intent of another pack", { intent: "services.bookings_today", params: { text: "x" } }],
    ["an intent without the pack prefix", { intent: "stock_lookup", params: { text: "x" } }],
    ["a missing intent key", { params: {} }],
    ["an extra key", { intent: null, note: "hi" }],
  ])("rejects %s with {intent: null}", async (_label, payload) => {
    expect(await ask("retail", JSON.stringify(payload))).toEqual({ intent: null });
  });
  it.each([["a period outside the enum", { period: "next_year" }], ["a missing period", {}], ["an extra parameter", { period: "this_week", x: 1 }]])(
    "rejects %s for bookings_range",
    async (_label, params) => {
      expect(await translateWithFake("services", "booking pekan ini", JSON.stringify({ intent: "services.bookings_range", params }))).toEqual({ intent: null });
    },
  );
  it("accepts a valid bookings_range period", async () => {
    expect(await translateWithFake("services", "booking pekan ini", JSON.stringify({ intent: "services.bookings_range", params: { period: "this_week" } }))).toEqual({
      intent: "services.bookings_range",
      params: { period: "this_week" },
    });
  });
  it("rejects text that is not JSON and JSON wrapped in prose", async () => {
    expect(await ask("retail", "I think it is stock_lookup")).toEqual({ intent: null });
    expect(await ask("retail", 'Sure! {"intent": null}')).toEqual({ intent: null });
  });
});
describe("translateQuestion: gateway use (T2, T6, T7, T8)", () => {
  it("makes exactly one call, under the routine association question.translate", async () => {
    const fake = createFakeAdapter({ kind: "success", text: JSON.stringify({ intent: null }) });
    await translateQuestion({ question: "apa kabar", pack: "retail", tenantId: TENANT_ID, gateway: createModelGateway(fake, NO_ACCOUNTING) });
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].association).toEqual({ kind: "routine", routineContext: "question.translate" });
  });
  it("sends the message and the registered intents of the pack only, with no tenant data", async () => {
    const fake = createFakeAdapter({ kind: "success", text: JSON.stringify({ intent: null }) });
    await translateQuestion({ question: "apa kabar", pack: "retail", tenantId: TENANT_ID, gateway: createModelGateway(fake, NO_ACCOUNTING) });
    const sent = JSON.stringify({ system: fake.calls[0].system, messages: fake.calls[0].messages }); // the prompt; tenantId travels only as the gateway's own field
    expect(sent).toContain("apa kabar");
    for (const id of ["retail.stock_lookup", "retail.stock_low", "retail.price_lookup"]) expect(sent).toContain(id);
    expect(sent).not.toContain("services.");
    expect(sent).not.toContain(TENANT_ID);
  });
  it("a provider failure ends in {intent: null}", async () => {
    const fake = createFakeAdapter({ kind: "provider_error", message: "boom" });
    expect(await translateQuestion({ question: "stok?", pack: "retail", tenantId: TENANT_ID, gateway: createModelGateway(fake, NO_ACCOUNTING) })).toEqual({ intent: null });
  });
  it("a call that exceeds the timeout ends in {intent: null}", async () => {
    const fake = createFakeAdapter({ kind: "hang" });
    const out = await translateQuestion({ question: "stok?", pack: "retail", tenantId: TENANT_ID, gateway: createModelGateway(fake, NO_ACCOUNTING), timeoutMs: 50 });
    expect(out).toEqual({ intent: null });
  });
});
