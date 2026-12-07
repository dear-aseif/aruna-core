import { createModelGateway } from "@/server/gateway";
import { translateQuestion, type TranslationResult } from "@/server/questions/translator";
import { createFakeAdapter } from "./fake-adapter";
/**
 * Shared by the acceptance batteries (design amendment #31, T9). Each row is a natural question and the
 * translation expected from it. The model is the test-only fake adapter programmed to answer with the
 * expected JSON, so the battery proves the translator's contract (prompt -> strict JSON -> validated
 * result), not model quality. Live model accuracy is measured separately in 17.4.
 */
export type Row = [question: string, expected: TranslationResult];
export const TENANT_ID = "00000000-0000-4000-8000-000000000017";
/** Test tenant is synthetic and has no row, so the audit sink is replaced (accounting itself is covered by the gateway tests). */
export const NO_ACCOUNTING = { accounting: { recordAttempt: async () => {}, recordOutcome: async () => {} } };
export const THRESHOLD = 0.9;
export async function translateWithFake(pack: string, question: string, modelText: string): Promise<TranslationResult> {
  const fake = createFakeAdapter({ kind: "success", text: modelText });
  return translateQuestion({ question, pack, tenantId: TENANT_ID, gateway: createModelGateway(fake, NO_ACCOUNTING) });
}
/** Runs the table and returns the share of rows where intent and params both match. */
export async function runBattery(pack: string, rows: Row[]): Promise<{ rate: number; wrong: string[] }> {
  const wrong: string[] = [];
  for (const [question, expected] of rows) {
    let got: TranslationResult | string;
    try {
      got = await translateWithFake(pack, question, JSON.stringify(expected));
    } catch (e) {
      got = String(e);
    }
    if (JSON.stringify(got) !== JSON.stringify(expected)) wrong.push(question);
  }
  return { rate: (rows.length - wrong.length) / rows.length, wrong };
}
