/**
 * Tenant born from chat (design amendment #32, S1-S9). Task 18.2: the flow core. Task 18.3: what each pack
 * asks comes from its setup fragment (apps/*), registered on the pack and read through src/server/packs.
 */
import { assemble, newState, questionOrder, step } from "./machine";
import type { SetupDraft, SetupState, SetupStep } from "./types";
export type { SetupOwner, SetupDraft, SetupState, SetupReply, SetupStep } from "./types";
export { submitSetupMessage, tenantIdForAccount, loadSetup, setupOwnerFromToken, SetupBirthError, SETUP_DRAFT_AUDIT_TYPE, SETUP_APPROVED_AUDIT_TYPE } from "./service";
export { replyFor as setupReplyFor } from "./machine";
export { listSetupPackIds as setupPackIds } from "../packs";
/** Ordered question ids for a registered pack (S2). */
export function setupQuestionOrder(packId: string): string[] {
  return questionOrder(packId);
}
/** A new conversation, waiting at the business-type question. */
export function newSetupState(): SetupState {
  return newState();
}
/** One pure step of the machine: validate the answer, store it, pick the next question (S2, S3, S4, S5). No I/O. */
export function setupStep(state: SetupState, input: string): SetupStep {
  return step(state, input);
}
/** Assemble the Playbook draft from the stored answers (code, no model; S4). */
export function assembleDraft(state: SetupState): SetupDraft {
  return assemble(state);
}
