import type { TenantTx } from "../dal";
import type { Language } from "../../i18n/strings";

/**
 * TEST-FIRST STUB (task 16.2). Not the implementation: task 16.3 replaces this file with the real
 * registry (design §2.6 amendment #9, seam R5). It exists only so the 16.2 tests compile and fail
 * for the right reason ("not implemented") instead of failing on a missing module.
 *
 * Assumed shape (the approved seam is `registerQuestionIntent({ pack, id, recognize, answer })`,
 * "shaped like registerRoutineStep"; the lookup mirrors `stepsForPack`):
 *   - `recognize(text)` is deterministic, pure and returns the intent's parameters, or null.
 *   - `answer(tx, params, ctx)` composes the reply text from facts read on the tenant transaction.
 *   - `questionIntentsForPack(pack)` returns the intents of one pack, in registration order.
 */
export interface QuestionContext {
  language: Language;
  /** The Playbook timezone: "today" for the tenant is the date in this zone. */
  timezone: string;
  /** The instant of the question (the business date is derived from it). */
  now: Date;
}
export interface QuestionIntent<P = unknown> {
  pack: string;
  id: string;
  recognize(text: string): P | null;
  answer(tx: TenantTx, params: P, ctx: QuestionContext): Promise<string>;
}

const NOT_IMPLEMENTED = "not implemented: question intent registry (task 16.3)";

export function registerQuestionIntent<P>(_intent: QuestionIntent<P>): void {
  throw new Error(NOT_IMPLEMENTED);
}

/** STUB: returns no intents until 16.3 / 16.4 land. */
export function questionIntentsForPack(_pack: string): QuestionIntent[] {
  return [];
}
