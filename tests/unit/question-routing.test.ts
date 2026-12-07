import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import "@/server/packs";
import { NotFoundError, withTenant } from "@/server/dal";
import { closeAllPools } from "@/server/db";
import { sendChatMessage, type GatewayFactory } from "@/server/chat";
import { createModelGateway } from "@/server/gateway";
import { createFakeAdapter } from "../support/fake-adapter";
import { ask, commandCountOf, seedQuestionShop, seedQuestionStudio, taskCountOf, threadIdFor, type QuestionTenant } from "../support/question-fixtures";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
// Task 16.2 (design §2.6 amendment #9: R1, R6, R7, Decisions A and B): intent-based routing in every
// thread, through the real chat service. Written BEFORE the implementation (16.3): expected to fail
// until then. Real database, synthetic tenants, fake provider adapter.
//
// NOTE for 16.3: tests/unit/chat-routing.test.ts still pins the superseded 8.3/9.4 rule
// ("a question in a specialist thread is a command"). R1 supersedes it; update that case in 16.3.
vi.setConfig({ testTimeout: 180_000, hookTimeout: 240_000 });

const run = randomBytes(4).toString("hex");
const SHOP = randomUUID();
const SHOP2 = randomUUID();
const STUDIO = randomUUID();
let shop: QuestionTenant;
let shop2: QuestionTenant;
let studio: QuestionTenant;
const fake = createFakeAdapter({ kind: "success", text: JSON.stringify({ action_type: "chat.test.draft", fields: { item: "x" } }) });
let factoryCalls = 0;
const gatewayFor: GatewayFactory = async () => {
  factoryCalls++;
  return createModelGateway(fake);
};
const auditCount = (t: QuestionTenant) => withTenant(t.caller, async (tx) => Number((await tx.maybeOne<{ n: string }>("select count(*) n from audit_log"))!.n));

beforeAll(async () => {
  shop = await seedQuestionShop({ tenantId: SHOP, run, label: "rs" });
  shop2 = await seedQuestionShop({ tenantId: SHOP2, run, label: "rt", bspStock: { L: 5 } });
  studio = await seedQuestionStudio({ tenantId: STUDIO, run, label: "rd" });
}, 300_000);
afterAll(async () => {
  await closeAllPools();
});

const TRIGGER = "cek stock baju seragam putih LP hari ini tinggal berapa bro?";

/** Run one message and report what changed: tasks, command audit entries, model traffic. */
async function observe(t: QuestionTenant, agent: string, body: string) {
  const tasks = await taskCountOf(t.caller);
  const commands = await commandCountOf(t.caller);
  const modelCalls = fake.calls.length;
  const factory = factoryCalls;
  const r = await ask(t, agent, body, gatewayFor);
  return {
    ...r,
    newTasks: (await taskCountOf(t.caller)) - tasks,
    newCommands: (await commandCountOf(t.caller)) - commands,
    modelCalls: fake.calls.length - modelCalls,
    gatewaysBuilt: factoryCalls - factory,
  };
}

describe("a recognized question is answered in the same thread and creates no task (R1, R7, Decision B)", () => {
  it.each([
    ["Maestro thread", "maestro"],
    ["Stock specialist thread", "stock"],
  ])("trigger sentence in the %s", async (_n, agent) => {
    const o = await observe(shop, agent, TRIGGER);
    expect(o.result).toMatchObject({ route: "question", task: null, threadId: o.threadId });
    expect(o.newTasks).toBe(0);
    expect(o.newCommands).toBe(0);
    expect(o.modelCalls).toBe(0);
    expect(o.gatewaysBuilt).toBe(0);
    expect(o.messages.slice(-2).map((m) => m.sender)).toEqual(["owner", "agent"]); // recorded in the thread it was asked in
    expect(o.asked.body).toBe(TRIGGER);
    expect(o.reply.body).toMatch(/27/);
  });
  it("a recognized intent decides the route first, whatever the sentence form (Decision B): command-shaped, no question mark", async () => {
    const o = await observe(shop, "maestro", "cek stok KSD-PTH-L");
    expect(o.result).toMatchObject({ route: "question", task: null });
    expect(o.newTasks).toBe(0);
    expect(o.reply.body).toMatch(/3/);
  });
  it("an existing 8.3 Maestro question is answered in a specialist thread too (R1: every thread)", async () => {
    const o = await observe(shop, "stock", "What is waiting for my approval?");
    expect(o.result).toMatchObject({ route: "question", task: null });
    expect(o.newTasks).toBe(0);
    expect(o.messages.slice(-2).map((m) => m.sender)).toEqual(["owner", "agent"]);
    expect(o.modelCalls).toBe(0);
  });
  it("an existing 8.3 Maestro question is still answered in the Maestro thread, unchanged", async () => {
    const o = await observe(studio, "maestro", "What is waiting for my approval?");
    expect(o.result).toMatchObject({ route: "question", task: null });
    expect(o.reply.body).toBe("Nothing is waiting for your approval.");
  });
  it("the answer is recorded with audit entries carrying an actor identity, and no task", async () => {
    const before = await auditCount(shop);
    await observe(shop, "maestro", TRIGGER);
    const after = await withTenant(shop.caller, (tx) =>
      tx.query<{ actor: string; actor_id: string; type: string; task_id: string | null }>("select actor, actor_id, type, task_id from audit_log order by seq desc limit 20"),
    );
    expect(await auditCount(shop)).toBeGreaterThan(before);
    const fresh = after.slice(0, (await auditCount(shop)) - before);
    expect(fresh.length).toBeGreaterThan(0);
    for (const e of fresh) {
      expect(e.actor_id.length).toBeGreaterThan(0);
      expect(e.task_id).toBeNull();
      expect(e.type).not.toBe("command.received");
    }
  });
});

describe("agent-activity questions stay with the core handling (founder-confirmed)", () => {
  // "What is the Stock agent doing?" mentions "stock" but is not a stock lookup: no Retail intent
  // recognizes it, so it is answered by the core agent_activity path (the 8.3 Maestro answer).
  it.each([
    ["Maestro thread", "maestro"],
    ["Stock specialist thread", "stock"],
  ])("'What is the Stock agent doing?' in the %s is answered as agent activity, not as a stock lookup", async (_n, agent) => {
    const { classifyQuestion } = await import("@/server/maestro/answers");
    const { questionIntentsForPack } = await import("@/server/questions/registry");
    expect(classifyQuestion("What is the Stock agent doing?", [{ id: "stock", label: "Stock" }])).toMatchObject({ kind: "agent_activity", agent: "stock" });
    expect(questionIntentsForPack("retail").filter((i) => i.recognize("What is the Stock agent doing?") !== null)).toEqual([]);
    const o = await observe(shop, agent, "What is the Stock agent doing?");
    expect(o.result).toMatchObject({ route: "question", task: null });
    expect(o.newTasks).toBe(0);
    expect(o.modelCalls).toBe(0);
    // no stock-lookup facts (SKUs or the seeded quantities) in the answer
    expect(o.reply.body).not.toMatch(/KSD-|CSD-|KSMP-|CSMP-|RSMA-|BSP-/);
  });
});

describe("commands are unchanged (R1)", () => {
  it.each([
    ["Maestro thread", "maestro"],
    ["Stock specialist thread", "stock"],
  ])("an unrecognized command in the %s still becomes a task, audited, linked to the owner message", async (_n, agent) => {
    const body = "Tolong rapikan catatan minggu ini";
    const o = await observe(shop, agent, body);
    expect(o.result.route).toBe("command");
    expect(o.result.task?.id).toBeTruthy();
    expect(o.newTasks).toBe(1);
    expect(o.newCommands).toBe(1);
    expect(o.messages.find((m) => m.taskId === o.result.task!.id)?.body).toBe(body);
  });
  it("a command in a Services tenant still becomes a task", async () => {
    const o = await observe(studio, "maestro", "Confirm the booking for Sari tomorrow at 10:00");
    expect(o.result.route).toBe("command");
    expect(o.newTasks).toBe(1);
  });
  it("an unrecognized question in a SPECIALIST thread gets no clarification: it stays a command (R6 is Maestro-only)", async () => {
    const o = await observe(shop, "stock", "Kapan matahari terbit di Bima?");
    expect(o.result.route).toBe("command");
    expect(o.newTasks).toBe(1);
  });
});

describe("clarification fallback (R6, Decision A): Maestro thread only, no task", () => {
  it.each([
    ["ends with a question mark", "Is the weather nice in Bima?"],
    ["ends with a question mark (Indonesian)", "Kapan matahari terbit di Bima?"],
    ["interrogative start, no question mark (Indonesian)", "bagaimana kabar toko hari ini"],
    ["interrogative start, no question mark (English)", "what colour do you like"],
    ["question mark after command wording", "Tolong rapikan catatan minggu ini, bisa?"],
  ])("%s", async (_n, text) => {
    const o = await observe(shop, "maestro", text);
    expect(o.result.task).toBeNull();
    expect(o.newTasks).toBe(0);
    expect(o.newCommands).toBe(0);
    expect(o.modelCalls).toBe(1); // amendment #31 (T1): one translator call, and it did not match
    expect(o.gatewaysBuilt).toBe(1);
    expect(o.messages.slice(-2).map((m) => m.sender)).toEqual(["owner", "agent"]);
    expect(o.asked.body).toBe(text);
    expect(o.asked.taskId).toBeNull();
    expect(o.reply.body.trim().length).toBeGreaterThan(0);
  });
  it("the clarification is bilingual: the Indonesian tenant text differs from the English one", async () => {
    const en = (await observe(shop, "maestro", "Is the weather nice in Bima?")).reply.body;
    const { setUiLanguage } = await import("@/server/settings");
    await withTenant(shop.caller, (tx) => setUiLanguage(tx, "id"));
    try {
      const id = (await observe(shop, "maestro", "Is the weather nice in Bima?")).reply.body;
      expect(id).not.toBe(en);
    } finally {
      await withTenant(shop.caller, (tx) => setUiLanguage(tx, "en"));
    }
  });
});

describe("question translator (design amendment #31, T1, T3, T7, T10)", () => {
  // A paraphrase no deterministic recognizer matches, so before #31 it ended in clarification.
  const PARAPHRASE = "baju seragam putih LP ukuran L masih ada berapa ya?";
  const translatorFake = createFakeAdapter({ kind: "success", text: JSON.stringify({ intent: "retail.stock_lookup", params: { text: "ignored model text" } }) });
  const translatorFor: GatewayFactory = async () => createModelGateway(translatorFake);
  it("Maestro thread: a missed question is translated by one call and answered from live data, no task", async () => {
    const tasks = await taskCountOf(shop.caller);
    const calls = translatorFake.calls.length;
    const r = await ask(shop, "maestro", PARAPHRASE, translatorFor);
    expect(r.result).toMatchObject({ route: "question", task: null });
    expect(translatorFake.calls.length - calls).toBe(1);
    expect(translatorFake.calls.at(-1)!.association).toEqual({ kind: "routine", routineContext: "question.translate" });
    expect(await taskCountOf(shop.caller)).toBe(tasks);
    expect(r.reply.body).toMatch(/BSP-LP-L/); // the answer matched the owner's own words, not the model's text
  });
  it("Maestro thread: an invalid translation ends in clarification, never in an answer", async () => {
    translatorFake.program({ kind: "success", text: JSON.stringify({ intent: "services.bookings_today", params: { text: PARAPHRASE } }) });
    const r = await ask(shop, "maestro", PARAPHRASE, translatorFor);
    expect(r.result).toMatchObject({ route: "clarification", task: null });
    expect(r.reply.body).not.toMatch(/BSP-/);
  });
  it("Maestro thread: a provider failure ends in clarification", async () => {
    translatorFake.program({ kind: "provider_error" });
    const r = await ask(shop, "maestro", PARAPHRASE, translatorFor);
    expect(r.result).toMatchObject({ route: "clarification", task: null });
  });
  it("specialist thread: the translator is never called (T10)", async () => {
    translatorFake.program({ kind: "success", text: JSON.stringify({ intent: "retail.stock_lookup", params: { text: PARAPHRASE } }) });
    const calls = translatorFake.calls.length;
    const r = await ask(shop, "stock", PARAPHRASE, translatorFor);
    expect(r.result.route).toBe("command");
    const translateCalls = translatorFake.calls.slice(calls).filter((c) => c.association.kind === "routine" && c.association.routineContext === "question.translate");
    expect(translateCalls).toHaveLength(0); // the command's own draft call is task-associated
  });
});
describe("pack scoping and tenant isolation of routing (R5)", () => {
  it("a Services tenant does not get Retail answers: the stock question gets a clarification, never stock figures", async () => {
    const o = await observe(studio, "maestro", TRIGGER);
    expect(o.result.task).toBeNull();
    expect(o.newTasks).toBe(0);
    expect(o.reply.body).not.toMatch(/27|KSD-|BSP-/);
  });
  it("a Retail tenant does not get Services answers: 'booking hari ini apa saja' is not recognized there and becomes a task", async () => {
    const o = await observe(shop, "maestro", "booking hari ini apa saja");
    expect(o.result.route).toBe("command");
    expect(o.newTasks).toBe(1);
  });
  it("two Retail tenants are answered from their own stock", async () => {
    const a = (await observe(shop, "maestro", TRIGGER)).reply.body;
    const b = (await observe(shop2, "maestro", TRIGGER)).reply.body;
    expect(a).toMatch(/27/);
    expect(b).not.toMatch(/27/);
    expect(b).toMatch(/\b5\b/);
  });
  it("another tenant's thread is refused on the question path and nothing is written", async () => {
    const theirs = await threadIdFor(shop2.token, "maestro");
    const tasks = await taskCountOf(shop2.caller);
    const audits = await auditCount(shop2);
    await expect(sendChatMessage(shop.token, { threadId: theirs, body: TRIGGER }, gatewayFor)).rejects.toBeInstanceOf(NotFoundError);
    expect(await taskCountOf(shop2.caller)).toBe(tasks);
    expect(await auditCount(shop2)).toBe(audits);
  });
});
