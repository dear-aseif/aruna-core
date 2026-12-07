import type { TenantTx } from "../dal";
import type { Language } from "../../i18n/strings";
/**
 * The question-intent registry (task 16.3, design §2.6 amendment #9, R5). A pack registers the
 * business-data questions it can answer; the core calls the active pack's recognizers and stays
 * pack-blind. Same shape as `registerRoutineStep`: pack-scoped, ids unique, registration order kept.
 *
 *   - `recognize` is pure and deterministic (no model, no I/O): it returns a match value, or null.
 *   - `answer` runs on the owner's tenant transaction and composes the reply from facts only,
 *     in the tenant's language. It must write nothing.
 */
export interface QuestionContext {
  language: Language;
  /** The Playbook timezone: "today" for the tenant is the date in this zone. */
  timezone: string;
  /** The instant of the question, from database time (the business date is derived from it). */
  now: Date;
  /** The owner's message as written. */
  question: string;
}
export interface QuestionIntent<M = unknown> {
  /** Unique across the registry; prefix with the pack id (e.g. "retail.stock_lookup"). */
  id: string;
  /** The pack id whose tenants this intent applies to. */
  pack: string;
  /**
   * One-line bilingual description for the question translator (amendment #31, T2). Additive and
   * optional: an intent without one is never offered to the translator.
   */
  description?: { en: string; id: string };
  /**
   * Closed parameter enum for the translator (T2, T4). Absent: the intent takes the match its
   * `answer()` already accepts, `{ text: <the owner's message> }`.
   */
  params?: { name: string; values: readonly string[] };
  recognize(text: string): M | null;
  answer(tx: TenantTx, match: M, ctx: QuestionContext): Promise<string>;
}
const intents = new Map<string, QuestionIntent>();
export function registerQuestionIntent<M>(intent: QuestionIntent<M>): void {
  if (intents.has(intent.id)) throw new Error(`question intent already registered: ${intent.id}`);
  intents.set(intent.id, intent as unknown as QuestionIntent);
}
/** The intents that apply to a tenant of `pack`, in registration order. */
export function questionIntentsForPack(pack: string): QuestionIntent[] {
  return [...intents.values()].filter((i) => i.pack === pack);
}
