import { randomUUID } from "node:crypto";
import { loadRetailCatalog } from "../../../apps/toko-seragam-retail/src/catalog-loader";
import type { RetailCatalog } from "../../../apps/toko-seragam-retail/src/pack";
import { loadTreatments } from "../../../apps/denana-services/src/treatments-loader";
import type { ServicesCatalog } from "../../../apps/denana-services/src/pack";
import { resolveAccountSession } from "../auth/service";
import { withAccount, withTenant, type AccountTx, type Caller, type TenantTx } from "../dal";
import { activatePlaybook, validatePlaybook } from "../playbook";
import { ensureThreadsTx } from "../threads";
import { assemble, newState, replyFor, step } from "./machine";
import type { SetupOwner, SetupReply, SetupState, SetupStep } from "./types";
/**
 * Server side of the tenant-born-from-chat flow (design amendment #32, S1, S5, S6, S8, S9).
 * The conversation state lives in `setup_drafts` (keyed by account, resumable across sessions). Nothing
 * of the business exists until the explicit approval; then the tenant is created and activated through
 * the EXISTING Playbook activation path. No model is called anywhere on this path.
 */
export const SETUP_DRAFT_AUDIT_TYPE = "setup.draft_assembled";
export const SETUP_APPROVED_AUDIT_TYPE = "setup.approved";
export class SetupBirthError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SetupBirthError";
  }
}
interface DraftRow {
  state: SetupState;
  born_tenant_id: string | null;
}
function normalizeEmail(email: string): string {
  return String(email ?? "").trim().toLowerCase();
}
/** The tenant born for (or already attached to) this account: a finished birth, else the profile's tenant. */
async function linkedTenant(tx: AccountTx): Promise<string | null> {
  const born = await tx.maybeOne<{ born_tenant_id: string }>("select born_tenant_id from setup_drafts where account_id = $1 and born_at is not null", [tx.accountId]);
  if (born) return born.born_tenant_id;
  const p = await tx.maybeOne<{ tenant_id: string }>("select tenant_id from profiles where user_id = $1 and tenant_id is not null", [tx.accountId]);
  return p?.tenant_id ?? null;
}
/** The tenant born for this account, or null (S1, S9). */
export function tenantIdForAccount(accountId: string): Promise<string | null> {
  return withAccount(accountId, linkedTenant);
}
/** Where the stored conversation stands, without changing anything (resume, S9). */
export async function loadSetup(owner: SetupOwner): Promise<{ reply: SetupReply; state: SetupState }> {
  return withAccount(owner.accountId, async (tx) => {
    const tenantId = await linkedTenant(tx);
    const row = await tx.maybeOne<DraftRow>("select state, born_tenant_id from setup_drafts where account_id = $1", [tx.accountId]);
    const state = row?.state ?? newState();
    return { state, reply: tenantId ? { kind: "has_tenant" as const, tenantId } : replyFor(state) };
  });
}
/**
 * One owner message: load the account's stored state, take one step, store it, and only on the explicit
 * approval of a validated draft birth the tenant (S5, S6, S8). Everything before the approval touches
 * no business data; the answers are kept only in the account's own setup draft.
 */
export async function submitSetupMessage(owner: SetupOwner, text: string): Promise<SetupStep> {
  const email = normalizeEmail(owner.email);
  const stored = await withAccount(owner.accountId, async (tx) => {
    const tenantId = await linkedTenant(tx);
    if (tenantId) return { kind: "linked", tenantId } as const;
    await tx.query(
      "insert into setup_drafts (account_id, email, state) values ($1, $2, $3::jsonb) on conflict (account_id) do nothing",
      [tx.accountId, email, JSON.stringify(newState())],
    );
    // One message at a time per account: the row lock serializes concurrent sends.
    const row = (await tx.maybeOne<DraftRow>("select state, born_tenant_id from setup_drafts where account_id = $1 for update", [tx.accountId]))!;
    const next = step(row.state, text);
    const born = row.born_tenant_id ?? (next.approved ? randomUUID() : null);
    await tx.query("update setup_drafts set state = $2::jsonb, born_tenant_id = $3, updated_at = now() where account_id = $1", [
      tx.accountId,
      JSON.stringify(next.state),
      born,
    ]);
    return { kind: "step", next, born } as const;
  });
  if (stored.kind === "linked") {
    return { state: (await loadSetup(owner)).state, reply: { kind: "has_tenant", tenantId: stored.tenantId } };
  }
  if (!stored.next.approved || !stored.born) return stored.next;
  const tenantId = await birth(owner, stored.born, stored.next.state);
  return { state: { ...stored.next.state, current: "done" }, reply: { kind: "activated", tenantId } };
}
/**
 * The birth, after the approval is stored. Each stage is one transaction and is safe to repeat, so a failure
 * in between is retried by the owner's next "ya, aktifkan" under the SAME reserved tenant id:
 *  1. tenant row, with the draft and approval audit entries (owner as actor), in one transaction;
 *  2. the existing Playbook activation (tenant profile fields, active version, settings, its own audit entry);
 *  3. the seed records of the draft's catalog and the threads (Maestro first);
 *  4. the account is linked to the tenant and its tenant-less sessions are revoked.
 */
async function birth(owner: SetupOwner, tenantId: string, state: SetupState): Promise<string> {
  const draft = assemble(state);
  const checked = validatePlaybook(draft);
  if (!checked.ok) throw new SetupBirthError("approved draft no longer passes the Playbook validator");
  const pb = checked.playbook;
  const caller: Caller = { tenantId, actor: "owner", actorId: owner.accountId };
  await withTenant(
    caller,
    async (tx) => {
      await tx.query("insert into tenants (id, name, type, timezone) values ($1, $2, $3, $4) on conflict (id) do nothing", [
        tenantId,
        pb.business.name,
        pb.business.type,
        pb.business.timezone,
      ]);
      const facts = { pack: pb.pack, items: state.items.length };
      if (!(await hasAudit(tx, SETUP_DRAFT_AUDIT_TYPE))) await tx.audit(SETUP_DRAFT_AUDIT_TYPE, facts);
      if (!(await hasAudit(tx, SETUP_APPROVED_AUDIT_TYPE))) await tx.audit(SETUP_APPROVED_AUDIT_TYPE, facts);
    },
    "service",
  );
  const active = await withTenant(caller, (tx) => tx.maybeOne("select 1 from playbooks where active"), "service");
  if (!active) {
    const r = await activatePlaybook(caller, draft);
    if (!r.ok) throw new SetupBirthError("activation refused");
  }
  await withTenant(
    caller,
    async (tx) => {
      // Seed records: exactly what the draft says (S6); insert-if-missing loaders, as for the proof tenants.
      if (pb.pack === "retail") await loadRetailCatalog(tx, pb.catalog as RetailCatalog);
      else if (pb.pack === "services") await loadTreatments(tx, pb.catalog as ServicesCatalog);
      await ensureThreadsTx(tx);
    },
    "service",
  );
  await withAccount(
    owner.accountId,
    async (tx) => {
      await tx.query("update setup_drafts set state = $2::jsonb, born_at = now(), updated_at = now() where account_id = $1", [
        owner.accountId,
        JSON.stringify({ ...state, current: "done" }),
      ]);
      await tx.query("update profiles set tenant_id = $2, updated_at = now() where user_id = $1 and tenant_id is null", [owner.accountId, tenantId]);
      await tx.query("update sessions set revoked_at = now() where user_id = $1 and tenant_id is null and revoked_at is null", [owner.accountId]);
    },
    { role: "service", tenantId },
  );
  return tenantId;
}
async function hasAudit(tx: TenantTx, type: string): Promise<boolean> {
  return (await tx.maybeOne("select 1 from audit_log where type = $1 and actor_id = $2", [type, tx.caller.actorId])) !== null;
}
/** The setup owner behind a session token (an account without a tenant), or null. The account is never taken from client input. */
export async function setupOwnerFromToken(token: unknown): Promise<SetupOwner | null> {
  const a = await resolveAccountSession(token);
  return a ? { accountId: a.accountId, email: a.email } : null;
}
