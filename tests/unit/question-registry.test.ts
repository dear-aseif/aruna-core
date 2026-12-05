import { randomBytes } from "node:crypto";
import { describe, expect, it } from "vitest";
import { questionIntentsForPack, registerQuestionIntent } from "@/server/questions/registry";

// Task 16.2 (design §2.6 amendment #9, R5): the pack-blind question-intent registry.
// Written before the implementation (16.3); expected to fail until then.
const run = randomBytes(3).toString("hex");
const make = (pack: string, id: string, word: string) => ({
  pack,
  id,
  recognize: (text: string) => (text.toLowerCase().includes(word) ? { word } : null),
  answer: async () => `answer:${id}`,
});

describe("registerQuestionIntent", () => {
  it("returns an intent only for its own pack, in registration order", () => {
    const a1 = make(`pack-a-${run}`, `a.one-${run}`, "alpha");
    const a2 = make(`pack-a-${run}`, `a.two-${run}`, "beta");
    const b1 = make(`pack-b-${run}`, `b.one-${run}`, "gamma");
    registerQuestionIntent(a1);
    registerQuestionIntent(b1);
    registerQuestionIntent(a2);
    expect(questionIntentsForPack(`pack-a-${run}`).map((i) => i.id)).toEqual([a1.id, a2.id]);
    expect(questionIntentsForPack(`pack-b-${run}`).map((i) => i.id)).toEqual([b1.id]);
    expect(questionIntentsForPack(`pack-none-${run}`)).toEqual([]);
  });
  it("refuses a duplicate registration of the same intent id", () => {
    const x = make(`pack-c-${run}`, `c.one-${run}`, "delta");
    registerQuestionIntent(x);
    expect(() => registerQuestionIntent(x)).toThrow(/already registered/i);
  });
  it("a registered recognizer is pure and deterministic: same text, same result", () => {
    const i = questionIntentsForPack(`pack-a-${run}`)[0];
    expect(i.recognize("alpha?")).toEqual({ word: "alpha" });
    expect(i.recognize("alpha?")).toEqual(i.recognize("alpha?"));
    expect(i.recognize("something else")).toBeNull();
  });
});
