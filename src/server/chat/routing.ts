import { classifyQuestion } from "../maestro/answers";
import type { KnownAgent } from "../maestro/queries";
import { MAESTRO_AGENT, type SpecialistDefinition } from "../agents";
/**
 * The chat routing rule (task 9.4, gate note 8.3). One explicit, deterministic rule decides what an
 * owner message is. No model takes part.
 *
 *   - A message in the Maestro thread that the Maestro's question recognizer (Indonesian and
 *     English) recognizes goes to `askMaestro`: it is answered from live data and creates no task.
 *   - Every other message goes to `submitCommand`: it creates a task and is audited.
 *   - A message in a specialist thread is always a command: live-data answers are given in the
 *     Maestro thread only (askMaestro refuses any other thread).
 */
export type ChatRoute = "question" | "command";
export function routeChatMessage(input: { threadAgent: string; body: string; agents: readonly KnownAgent[] }): ChatRoute {
  if (input.threadAgent !== MAESTRO_AGENT) return "command";
  return classifyQuestion(input.body, input.agents).kind === "unsupported" ? "command" : "question";
}

const escapeRe = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
/**
 * The specialist routing rule (task 12.4, deferred from 8.3). A command in the Maestro thread whose
 * text contains one of a specialist's keywords (whole words, case-insensitive; the specialists given
 * are the ones of the tenant's active pack) is taken by that specialist: the task is created for it
 * and its executor runs. Anything else, and every message in a specialist thread, stays with the
 * generic Maestro fallback or its own thread. Deterministic: no model takes part. When several
 * specialists match, the first by id wins (the list is sorted by id).
 */
export function specialistForCommand(input: { threadAgent: string; body: string; specialists: readonly Pick<SpecialistDefinition, "id" | "keywords">[] }): string | null {
  if (input.threadAgent !== MAESTRO_AGENT) return null;
  const text = input.body.toLowerCase();
  for (const s of input.specialists) {
    for (const kw of s.keywords ?? []) {
      const k = kw.trim().toLowerCase();
      if (k && new RegExp(`(?<![a-z0-9])${escapeRe(k)}(?![a-z0-9])`).test(text)) return s.id;
    }
  }
  return null;
}
