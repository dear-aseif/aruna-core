/**
 * Tenant born from chat (design amendment #32, S1-S9): NOT IMPLEMENTED.
 *
 * Task 18.1 ships only this stub so the acceptance tests (tests/unit/setup-flow.test.ts and
 * tests/unit/setup-birth.test.ts) compile and fail by design. Task 18.2 implements the flow core
 * and task 18.3 the pack setup fragments. The signatures below are the contract those tests pin;
 * 18.2 may refine them, and must update the tests in the same change if it does.
 */

export class SetupNotImplementedError extends Error {
  constructor(what: string) {
    super(`setup flow not implemented (tasks 18.2/18.3): ${what}`);
    this.name = "SetupNotImplementedError";
  }
}

/** The account that is talking to the setup thread. Taken from the session, never from client input. */
export interface SetupOwner {
  accountId: string;
  email: string;
}

/** Playbook draft as assembled by code (same shape the existing Playbook validator takes). */
export type SetupDraft = Record<string, unknown>;

/** Server-stored state of one setup conversation (pure value, serialisable). */
export interface SetupState {
  /** Id of the question currently waiting for an answer, or "summary" / "done". */
  current: string;
  /** Stored answers by question id (a correction overwrites). */
  answers: Record<string, unknown>;
  /** Catalog items collected so far, in order. */
  items: Record<string, unknown>[];
}

export type SetupReply =
  /** Ask this question (ids come from the pack setup fragment, text from the strings table). */
  | { kind: "question"; questionId: string }
  /** The answer was invalid: the SAME question is asked again, with a reason key. */
  | { kind: "invalid"; questionId: string; reasonKey: string }
  /** The assembled draft failed the Playbook validator: problem fields, then the related question. */
  | { kind: "problems"; fields: string[]; questionId: string }
  /** Draft summary awaiting the explicit approval. */
  | { kind: "summary"; draft: SetupDraft }
  /** Approved and activated through the existing activation path. */
  | { kind: "activated"; tenantId: string };

export interface SetupStep {
  state: SetupState;
  reply: SetupReply;
}

/** Ordered question ids for a registered pack, from its setup fragment (S2). */
export function setupQuestionOrder(_packId: string): string[] {
  throw new SetupNotImplementedError("setupQuestionOrder");
}

/** A new conversation, waiting at the business-type question. */
export function newSetupState(): SetupState {
  throw new SetupNotImplementedError("newSetupState");
}

/** One pure step of the machine: validate the answer, store it, pick the next question (S2, S3, S4, S5). No I/O. */
export function setupStep(_state: SetupState, _input: string): SetupStep {
  throw new SetupNotImplementedError("setupStep");
}

/** Assemble the Playbook draft from the stored answers (code, no model; S4). */
export function assembleDraft(_state: SetupState): SetupDraft {
  throw new SetupNotImplementedError("assembleDraft");
}

/** Server-backed step: loads/stores the account's state, and activates only on explicit approval (S5, S6, S8). */
export async function submitSetupMessage(_owner: SetupOwner, _text: string): Promise<SetupStep> {
  throw new SetupNotImplementedError("submitSetupMessage");
}

/** The tenant born for this account, or null (S1, S9). */
export async function tenantIdForAccount(_accountId: string): Promise<string | null> {
  throw new SetupNotImplementedError("tenantIdForAccount");
}
