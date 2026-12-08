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
  /**
   * Stored answers by question id (a correction overwrites). Fields of the catalog item being collected sit here
   * under their `catalog.*` ids until the item is complete.
   */
  answers: Record<string, unknown>;
  /** Catalog items collected so far, in order. */
  items: Record<string, unknown>[];
  /** Where to go after a correction has been answered (a question id or "summary"). */
  returnTo?: string;
}
export type SetupReply =
  /** Ask this question (ids come from the setup source, text from the strings table). */
  | { kind: "question"; questionId: string }
  /** The answer was invalid: the SAME question is asked again, with a reason key. */
  | { kind: "invalid"; questionId: string; reasonKey: string }
  /** The assembled draft failed the Playbook validator: problem fields, then the related question. */
  | { kind: "problems"; fields: string[]; questionId: string }
  /** Draft summary awaiting the explicit approval. */
  | { kind: "summary"; draft: SetupDraft }
  /** Approved and activated through the existing activation path. */
  | { kind: "activated"; tenantId: string }
  /** The account already has its tenant (one account, one tenant, S9): nothing was changed. */
  | { kind: "has_tenant"; tenantId: string };
export interface SetupStep {
  state: SetupState;
  reply: SetupReply;
  /** True only when this message was the explicit approval of a draft that passed the validator. The caller (server) then births the tenant. */
  approved?: true;
}
