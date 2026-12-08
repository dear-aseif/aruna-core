import { describe, expect, it } from "vitest";
import "@/server/packs";
import { validatePlaybook } from "@/server/playbook";
import { assembleDraft, newSetupState, setupQuestionOrder, setupStep, type SetupReply, type SetupState } from "@/server/setup";

// Task 18.1 (design amendment #32, S2-S5, S7): the deterministic question-and-answer machine, pure
// (no database, no model). Written BEFORE the implementation (18.2/18.3): fails by design until then
// (the stub throws "not implemented"). Synthetic data only.
//
// Assumptions pinned here that 18.2/18.3 may refine (and then update these tests in the same change):
//  - question ids as listed below; the first question is the business type ("pack");
//  - hours are answered as "<first day>-<last day> HH:MM-HH:MM" (Indonesian day names), e.g. "senin-sabtu 09:00-17:00";
//  - a Retail "variant" answer carries "<sku>, <size>, <colour>" because the Retail fragment needs size and colour per variant
//    (design S2 says "variant/SKU"; this is a gap flagged to the founder);
//  - the Playbook templates the validator requires are filled by code from the pack fragment, never asked.

const SERVICES_ORDER = ["pack", "business.name", "business.timezone", "hours", "assistantName", "catalog.name", "catalog.price", "catalog.durationMinutes"];
const RETAIL_ORDER = ["pack", "business.name", "business.timezone", "hours", "assistantName", "thresholds.lowStock", "catalog.name", "catalog.variant", "catalog.price"];

const SERVICES_PROFILE = ["services", "Studio Contoh", "Asia/Makassar", "senin-sabtu 09:00-17:00", "Sari"];
const RETAIL_PROFILE = ["retail", "Toko Contoh", "Asia/Makassar", "senin-sabtu 08:00-16:00", "Aruna", "5"];

function drive(answers: readonly string[], from: SetupState = newSetupState()): { state: SetupState; replies: SetupReply[] } {
  let state = from;
  const replies: SetupReply[] = [];
  for (const a of answers) {
    const s = setupStep(state, a);
    state = s.state;
    replies.push(s.reply);
  }
  return { state, replies };
}
const last = <T>(xs: readonly T[]): T => xs[xs.length - 1];

const SERVICES_FULL = [...SERVICES_PROFILE, "Facial Dasar", "150000", "60", "selesai"];
const RETAIL_FULL = [...RETAIL_PROFILE, "Kemeja Putih", "KP-S, S, Putih", "65000", "selesai"];

describe("question order follows the pack setup fragment (S2, S7)", () => {
  it("Services: profile, hours, assistant name, then name, price, duration", () => {
    expect(setupQuestionOrder("services")).toEqual(SERVICES_ORDER);
  });
  it("Retail: profile, hours, assistant name, thresholds, then name, variant/SKU, price", () => {
    expect(setupQuestionOrder("retail")).toEqual(RETAIL_ORDER);
  });
  it("starts at the business type; each valid answer asks exactly the next question, one at a time", () => {
    const { replies } = drive(SERVICES_PROFILE);
    expect(replies.map((r) => (r.kind === "question" ? r.questionId : r.kind))).toEqual(["business.name", "business.timezone", "hours", "assistantName", "catalog.name"]);
  });
  it("catalog items repeat name, price, duration until the owner answers 'selesai'", () => {
    const { replies } = drive([...SERVICES_PROFILE, "Facial Dasar", "150000", "60", "Facial Jerawat", "200000", "75"]);
    expect(replies.slice(5).map((r) => (r.kind === "question" ? r.questionId : r.kind))).toEqual([
      "catalog.price",
      "catalog.durationMinutes",
      "catalog.name",
      "catalog.price",
      "catalog.durationMinutes",
      "catalog.name",
    ]);
  });
  it("only registered packs can be picked", () => {
    const s = setupStep(newSetupState(), "mining");
    expect(s.reply).toMatchObject({ kind: "invalid", questionId: "pack" });
  });
  it("'selesai' with no catalog item yet does not finish: the name question is repeated", () => {
    const { state } = drive(SERVICES_PROFILE);
    expect(setupStep(state, "selesai").reply).toMatchObject({ kind: "invalid", questionId: "catalog.name" });
  });
});

describe("an invalid answer repeats the same question without advancing (S3)", () => {
  const cases: [string, string[], string, string][] = [
    ["empty business name", SERVICES_PROFILE.slice(0, 1), "   ", "business.name"],
    ["unknown time zone", SERVICES_PROFILE.slice(0, 2), "Mars/Olympus", "business.timezone"],
    ["close before open", SERVICES_PROFILE.slice(0, 3), "senin-sabtu 17:00-09:00", "hours"],
    ["unparseable hours", SERVICES_PROFILE.slice(0, 3), "setiap hari", "hours"],
    ["empty assistant name", SERVICES_PROFILE.slice(0, 4), "", "assistantName"],
    ["non-numeric price", [...SERVICES_PROFILE, "Facial Dasar"], "murah", "catalog.price"],
    ["negative price", [...SERVICES_PROFILE, "Facial Dasar"], "-5000", "catalog.price"],
    ["zero duration", [...SERVICES_PROFILE, "Facial Dasar", "150000"], "0", "catalog.durationMinutes"],
    ["non-numeric low-stock threshold", RETAIL_PROFILE.slice(0, 5), "banyak", "thresholds.lowStock"],
  ];
  it.each(cases)("%s", (_label, before, bad, questionId) => {
    const { state } = drive(before);
    const s = setupStep(state, bad);
    expect(s.reply).toMatchObject({ kind: "invalid", questionId });
    expect((s.reply as { reasonKey: string }).reasonKey).toMatch(/\S/);
    expect(s.state.current).toBe(state.current);
    expect(s.state.answers).toEqual(state.answers);
    expect(s.state.items).toEqual(state.items);
    // the same question can then be answered correctly and the flow moves on
    expect(setupStep(s.state, validAnswerFor(questionId)).reply.kind).toBe("question");
  });
});

function validAnswerFor(questionId: string): string {
  const ok: Record<string, string> = {
    "business.name": "Studio Contoh",
    "business.timezone": "Asia/Makassar",
    hours: "senin-sabtu 09:00-17:00",
    assistantName: "Sari",
    "catalog.price": "150000",
    "catalog.durationMinutes": "60",
    "thresholds.lowStock": "5",
  };
  return ok[questionId];
}

describe("a correction overwrites the stored answer (S3)", () => {
  it("'ubah jam' re-asks hours; the new answer replaces the old one and the flow continues where it was", () => {
    const { state } = drive([...SERVICES_PROFILE, "Facial Dasar"]);
    expect(state.current).toBe("catalog.price");
    const ask = setupStep(state, "ubah jam");
    expect(ask.reply).toEqual({ kind: "question", questionId: "hours" });
    const done = setupStep(ask.state, "selasa-kamis 10:00-14:00");
    expect(done.reply).toEqual({ kind: "question", questionId: "catalog.price" });
    expect(done.state.answers.hours).not.toEqual(state.answers.hours);
    expect(done.state.answers["business.name"]).toEqual(state.answers["business.name"]);
  });
  it("after the summary, a correction changes the draft", () => {
    const { state, replies } = drive(SERVICES_FULL);
    expect(last(replies).kind).toBe("summary");
    const ask = setupStep(state, "ubah jam");
    expect(ask.reply).toEqual({ kind: "question", questionId: "hours" });
    const done = setupStep(ask.state, "senin-jumat 08:00-12:00");
    expect(done.reply.kind).toBe("summary");
    const hours = (assembleDraft(done.state) as { hours: { day: string; open: string; close: string }[] }).hours;
    expect(hours.map((h) => h.day)).toEqual(["mon", "tue", "wed", "thu", "fri"]);
    expect(hours.every((h) => h.open === "08:00" && h.close === "12:00")).toBe(true);
  });
  it("an invalid correction keeps the previous answer", () => {
    const { state } = drive(SERVICES_FULL);
    const ask = setupStep(state, "ubah jam");
    const bad = setupStep(ask.state, "nanti saja");
    expect(bad.reply).toMatchObject({ kind: "invalid", questionId: "hours" });
    expect(bad.state.answers.hours).toEqual(state.answers.hours);
  });
});

describe("the assembled draft passes the existing Zod Playbook validation (S4)", () => {
  it("Services", () => {
    const { state } = drive(SERVICES_FULL);
    const r = validatePlaybook(assembleDraft(state));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.playbook).toMatchObject({
      business: { name: "Studio Contoh", timezone: "Asia/Makassar" },
      assistantName: "Sari",
      pack: "services",
      catalog: { treatments: [{ name: "Facial Dasar", price: 150000, durationMinutes: 60 }] },
    });
    expect(r.playbook.hours).toHaveLength(6);
  });
  it("Retail", () => {
    const { state } = drive(RETAIL_FULL);
    const r = validatePlaybook(assembleDraft(state));
    expect(r.ok).toBe(true);
    if (!r.ok) return;
    expect(r.playbook).toMatchObject({
      pack: "retail",
      thresholds: { lowStock: 5 },
      catalog: { products: [{ name: "Kemeja Putih", variants: [{ sku: "KP-S", size: "S", colour: "Putih", price: 65000 }] }] },
    });
  });
  it("is assembled by code: the same answers give the same draft", () => {
    const a = assembleDraft(drive(SERVICES_FULL).state);
    const b = assembleDraft(drive(SERVICES_FULL).state);
    expect(a).toEqual(b);
  });
});

describe("an incomplete or invalid draft is rejected with the problem fields; the flow returns to the related question (S4)", () => {
  it("a missing answer lists its field and returns to that question", () => {
    const { state } = drive(SERVICES_FULL);
    const answers = { ...state.answers };
    delete answers.hours;
    const s = setupStep({ ...state, answers, current: "summary" }, "ya, aktifkan");
    expect(s.reply).toEqual({ kind: "problems", fields: ["hours"], questionId: "hours" });
    expect(s.state.current).toBe("hours");
  });
  it("a draft with no catalog item lists catalog.treatments and returns to the catalog name question", () => {
    const { state } = drive(SERVICES_FULL);
    const s = setupStep({ ...state, items: [], current: "summary" }, "ya, aktifkan");
    expect(s.reply).toMatchObject({ kind: "problems", questionId: "catalog.name" });
    expect((s.reply as { fields: string[] }).fields).toContain("catalog.treatments");
  });
  it("Retail: a duplicate SKU is rejected by the validator and the flow returns to the variant question", () => {
    const { state } = drive([...RETAIL_PROFILE, "Kemeja Putih", "KP-S, S, Putih", "65000", "Kemeja Biru", "KP-S, M, Biru", "70000", "selesai"]);
    // the machine may refuse the duplicate on entry (invalid) or at the draft (problems); either way the SKU question is revisited
    const r = [setupStep(state, "ya, aktifkan").reply, ...drive(["selesai"], state).replies];
    const problem = r.find((x) => x.kind === "problems");
    expect(problem).toMatchObject({ kind: "problems", questionId: "catalog.variant" });
    expect((problem as { fields: string[] }).fields).toEqual(["catalog.products[1].variants[0].sku"]);
  });
});

describe("approval gate (S5)", () => {
  it("shows a summary of the draft first", () => {
    const { replies } = drive(SERVICES_FULL);
    const r = last(replies);
    expect(r.kind).toBe("summary");
    if (r.kind === "summary") expect(validatePlaybook(r.draft).ok).toBe(true);
  });
  // Task 18.3 (founder rule "not too rigid") supersedes the 18.1/18.2 assertion that only "ya, aktifkan" approves:
  // "ya", "aktifkan", "ya, aktifkan" and "yes" now approve (see setup-parsers.test.ts); everything else still does not.
  it.each(["ok", "ok deh", "mungkin", "ya aktifkan dong", "", "tidak"])("'%s' is not an approval: the flow stays at the summary", (text) => {
    const { state } = drive(SERVICES_FULL);
    const s = setupStep(state, text);
    expect(s.reply.kind).not.toBe("activated");
    expect(s.approved).toBeUndefined();
    expect(s.state.current).toBe("summary");
  });
  it.each(["ya", "aktifkan", "ya, aktifkan", "yes", "  YA, Aktifkan  "])("'%s' is an approval of the validated draft", (text) => {
    const { state } = drive(SERVICES_FULL);
    expect(setupStep(state, text).approved).toBe(true);
  });
});
