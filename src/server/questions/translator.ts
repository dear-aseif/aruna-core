import type { ModelGateway } from "../gateway";
/**
 * The question translator (design §2.6 amendment #31, T1-T10). TASK 17.1 STUB: the real
 * implementation lands in task 17.2. Until then every call fails, so the acceptance battery in
 * tests/unit/question-translator.test.ts and the pack translation tables fail by design.
 */
export type TranslationResult = { intent: string; params: Record<string, unknown> } | { intent: null };
export interface TranslateInput {
  /** The owner's message as written. */
  question: string;
  /** The tenant's active pack id; only its registered intents are candidates. */
  pack: string;
  /** Trusted tenant id (from the server-side Caller). */
  tenantId: string;
  gateway: ModelGateway;
  /** Per-call timeout in milliseconds. */
  timeoutMs?: number;
}
export async function translateQuestion(_input: TranslateInput): Promise<TranslationResult> {
  throw new Error("translateQuestion: not implemented (task 17.2)");
}
