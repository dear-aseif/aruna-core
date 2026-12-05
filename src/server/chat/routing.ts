import { classifyQuestion } from "../maestro/answers";
import type { KnownAgent } from "../maestro/queries";
import { MAESTRO_AGENT, type SpecialistDefinition } from "../agents";
import type { QuestionIntent } from "../questions/registry";
/**
 * The chat routing rule (task 9.4, gate note 8.3; intent-based in every thread since task 16.3,
 * design §2.6 amendment #9). One explicit, deterministic rule decides what an owner message is.
 * No model takes part.
 *
 *   1. A recognized intent decides first, whatever the sentence form and thread (Decision B): the
 *      active pack's recognizers, then the core Maestro recognizer (`classifyQuestion`). The
 *      message is answered in the same thread from live data and creates no task.
 *   2. Otherwise, in the Maestro thread only, a question-shaped message (Decision A) gets a short
 *      clarification reply and creates no task.
 *   3. Everything else is a command: it creates a task and is audited.
 */
export type ChatRoute = "question" | "clarification" | "command";

/** Decision A: ends with "?" or starts with an interrogative word. Anything else is a command. */
const INTERROGATIVE_START = /^(apa|berapa|siapa|kapan|di\s+mana|bagaimana|apakah|what|how\s+many|when|where|who|which|is|are|do|can)(?![\p{L}\p{N}])/iu;
export function isQuestionShaped(body: string): boolean {
  const text = body.trim();
  return text.endsWith("?") || INTERROGATIVE_START.test(text);
}

/** How a recognized question is answered: by one pack intent, or by the core Maestro answers. */
export type QuestionResolution = { source: "pack"; intent: QuestionIntent; match: unknown } | { source: "core" };
export function resolveQuestion(body: string, agents: readonly KnownAgent[], packIntents: readonly QuestionIntent[] = []): QuestionResolution | null {
  for (const intent of packIntents) {
    const match = intent.recognize(body);
    if (match !== null) return { source: "pack", intent, match };
  }
  return classifyQuestion(body, agents).kind === "unsupported" ? null : { source: "core" };
}

export function routeChatMessage(input: {
  threadAgent: string;
  body: string;
  agents: readonly KnownAgent[];
  /** The active pack's intents (from `questionIntentsForPack`). Empty: core intents only. */
  packIntents?: readonly QuestionIntent[];
}): ChatRoute {
  if (resolveQuestion(input.body, input.agents, input.packIntents) !== null) return "question";
  if (input.threadAgent === MAESTRO_AGENT && isQuestionShaped(input.body)) return "clarification";
  return "command";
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
