import { NotFoundError } from "../dal/errors";
import { withTenant, type Caller } from "../dal";
import { getActivePack, getActivePlaybook } from "../playbook";
import { getUiLanguage } from "../settings";
import { postMessageTx, type ThreadRow } from "../threads";
import { applyLazyExpiry, composeAnswerTx, fitMessage, queryKnownAgentsTx, QuestionNotPermittedError } from "../maestro";
import { resolveQuestion } from "../chat/routing";
import { questionIntentsForPack } from "./registry";
import { matchFromTranslation, type TranslationResult } from "./translator";
import { translate } from "../../i18n/strings";

/**
 * The thread-independent answer path (task 16.3, design §2.6 amendment #9, R1, R4, R7). The owner's
 * message and the reply are recorded in the thread the message was sent in, with one audit entry,
 * in one transaction. No task is created and no model is called: the reply is composed from the
 * active pack's intent or the core Maestro answers, from live facts, in the tenant's language.
 */
export const QUESTION_AUDIT_TYPE = "question.answered";
export interface InThreadAnswer {
  threadId: string;
  /** "pack" and "core": a recognized question. "clarification": nothing recognized (Maestro thread). */
  kind: "pack" | "core" | "clarification";
  intent: string;
  questionMessageId: string;
  answerMessageId: string;
  text: string;
}

export async function answerInThread(caller: Caller, input: { threadId: string; body: string; clarify?: boolean; translation?: TranslationResult }): Promise<InThreadAnswer> {
  if (caller.actor !== "owner") throw new QuestionNotPermittedError(caller.actor);
  await applyLazyExpiry(caller);
  return withTenant(caller, async (tx) => {
    if (typeof input?.threadId !== "string") throw new NotFoundError("threads");
    const thread = await tx.getById<ThreadRow>("threads", input.threadId); // another tenant's thread is invisible
    const language = await getUiLanguage(tx);
    const question = await postMessageTx(tx, { threadId: thread.id, sender: "owner", body: input.body });
    const resolved = resolveQuestion(question.body, await queryKnownAgentsTx(tx), questionIntentsForPack(await getActivePack(tx)));
    // A translated question (amendment #31): re-validated here against the registry; it never creates a task.
    const translated = !resolved && input.translation ? matchFromTranslation(await getActivePack(tx), input.translation, question.body) : null;
    let kind: InThreadAnswer["kind"];
    let intent: string;
    let text: string;
    if (resolved?.source === "pack") {
      kind = "pack";
      intent = resolved.intent.id;
      const timezone = (await getActivePlaybook(tx)).business.timezone;
      const now = (await tx.maybeOne<{ now: Date }>("select now() as now"))!.now;
      text = await resolved.intent.answer(tx, resolved.match, { language, timezone, now, question: question.body });
    } else if (translated) {
      kind = "pack";
      intent = translated.intent.id;
      const timezone = (await getActivePlaybook(tx)).business.timezone;
      const now = (await tx.maybeOne<{ now: Date }>("select now() as now"))!.now;
      text = await translated.intent.answer(tx, translated.match, { language, timezone, now, question: question.body });
    } else if (resolved) {
      const answer = await composeAnswerTx(tx, question.body, language);
      kind = "core";
      intent = answer.intent;
      text = answer.text;
    } else if (input.clarify) {
      kind = "clarification";
      intent = "clarification";
      text = translate(language, "chat.clarify");
    } else {
      throw new Error("no question intent recognizes this message"); // callers route only recognized or clarifiable messages here
    }
    const reply = await postMessageTx(tx, { threadId: thread.id, sender: "agent", body: fitMessage(text, language) });
    await tx.audit(QUESTION_AUDIT_TYPE, { intent, kind, thread_agent: thread.agent, ...(translated ? { translated: true } : {}), question_message_id: question.id, answer_message_id: reply.id }, null);
    return { threadId: thread.id, kind, intent, questionMessageId: question.id, answerMessageId: reply.id, text };
  });
}
