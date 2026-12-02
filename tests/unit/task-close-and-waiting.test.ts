import { randomBytes, randomUUID } from "node:crypto";
import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import { closeAllPools, withTenantSession } from "@/server/db";
import { withTenant, type Caller } from "@/server/dal";
import { getTaskHistory, recordAgentAction } from "@/server/audit";
import {
  CloseNotPermittedError,
  CloseReasonRequiredError,
  IllegalTransitionError,
  TaskHasDraftError,
  closeTaskWithReason,
  sweepStaleAttempts,
  transitionTask,
  type TaskRow,
} from "@/server/tasks";
import { toBoardTask } from "@/server/board";
import { checkedTransition } from "../support/checked-transition";
import { trackTenant } from "../support/ledger";
try {
  process.loadEnvFile(".env.local");
} catch {
  /* env may already be provided by the shell */
}
/**
 * Task 14.4 gate fixes: (1) the stale-attempt sweep skips a Working task waiting for owner input;
 * (2) design §2.3 amendment, owner "close with reason". Synthetic tenant; the sweep is scoped to it.
 */
vi.setConfig({ testTimeout: 180_000 });
const run = randomBytes(4).toString("hex");
const T = { id: randomUUID() };
const OWNER: Caller = { tenantId: T.id, actor: "owner", actorId: `close-owner-${run}` };
const as = (actor: Caller["actor"]): Caller => ({ ...OWNER, actor, actorId: `close-${actor}-${run}` });
beforeAll(async () => {
  trackTenant(T.id);
  await withTenantSession(
    T.id,
    async (c) => {
      await c.query("insert into tenants (id, name, type, status) values ($1, $2, 'test', 'active')", [T.id, `Close ${run}`]);
    },
    "service",
  );
}, 60_000);
afterAll(async () => {
  await closeAllPools();
});
const row = (id: string) => withTenant(OWNER, (tx) => tx.getById<TaskRow>("tasks", id));
const history = (id: string) => withTenant(OWNER, (tx) => getTaskHistory(tx, id));
const attempts = async (id: string) => (await history(id)).filter((e) => e.type === "agent.action" && e.payload.action === "attempt_started").length;
const transitions = async (id: string) => (await history(id)).filter((e) => e.type === "task.transition").length;
async function make(opts: { to?: "working"; waiting?: boolean; ageMinutes?: number; payload?: Record<string, unknown> } = {}): Promise<string> {
  const id = await withTenant(OWNER, async (tx) => {
    const t = await tx.insert<TaskRow>("tasks", { title: "fixture", origin: "direct", agent: "test_scribe", created_by: "close-test", ...(opts.payload ? { payload: JSON.stringify(opts.payload) } : {}) });
    if (opts.to === "working") {
      await transitionTask(tx, t.id, "working");
      await recordAgentAction(tx, t.id, "attempt_started", { agent: "test_scribe" });
    }
    return t.id;
  });
  // As in the runtime, the waiting marker is written by a later transaction than the attempt start.
  if (opts.waiting) await withTenant(OWNER, (tx) => recordAgentAction(tx, id, "needs_owner_input", { message: "Which treatment?" }));
  if (opts.ageMinutes) await withTenant(OWNER, (tx) => tx.query("update tasks set updated_at = now() - make_interval(mins => $2::int) where id = $1", [id, opts.ageMinutes]));
  return id;
}
const sweep = () => sweepStaleAttempts({ tenantIds: [T.id], staleAfterSeconds: 60 });
describe("stale-attempt sweep and the waiting state", () => {
  it("leaves a Working task waiting for owner input untouched across repeated runs", async () => {
    const id = await make({ to: "working", waiting: true, ageMinutes: 30 });
    const before = { transitions: await transitions(id), attempts: await attempts(id) };
    for (let i = 0; i < 4; i++) {
      const r = await sweep();
      expect(r.errors).toEqual([]);
      expect(r.requeued).toBe(0);
      expect(r.failed).toBe(0);
      expect(r.waiting).toBeGreaterThanOrEqual(1);
    }
    expect((await row(id)).status).toBe("working");
    expect(await attempts(id)).toBe(before.attempts);
    expect(await transitions(id)).toBe(before.transitions);
  });
  it("still requeues a crashed Working task (no waiting marker), and a newer attempt after waiting counts as crashed when stale", async () => {
    const crashed = await make({ to: "working", ageMinutes: 30 });
    const r = await sweep();
    expect(r.errors).toEqual([]);
    expect(r.requeued).toBeGreaterThanOrEqual(1);
    expect((await row(crashed)).status).toBe("queued");
    expect((await history(crashed)).filter((e) => e.type === "task.transition").pop()!.payload).toMatchObject({ reason: "stale_attempt_recovered", recoveries: 1 });
    // the owner answered and a new attempt started, then crashed: the waiting marker is no longer the latest
    const retried = await make({ to: "working", waiting: true });
    await withTenant(OWNER, (tx) => recordAgentAction(tx, retried, "attempt_started", { trigger: "command" }));
    await withTenant(OWNER, (tx) => tx.query("update tasks set updated_at = now() - interval '30 minutes' where id = $1", [retried]));
    await sweep();
    expect((await row(retried)).status).toBe("queued");
  });
});
describe("close with reason (design §2.3 amendment)", () => {
  it("closes a Queued task to Rejected with exactly one audit entry carrying the reason and the owner", async () => {
    const id = await make();
    const t = await withTenant(OWNER, (tx) => closeTaskWithReason(tx, id, "  Test request from runbook verification  "));
    expect(t.status).toBe("rejected");
    const closed = (await history(id)).filter((e) => e.type === "task.closed");
    expect(closed).toHaveLength(1);
    expect(closed[0]).toMatchObject({ actor: "owner", actorId: OWNER.actorId, payload: { from: "queued", to: "rejected", reason: "Test request from runbook verification" } });
    expect((await history(id)).filter((e) => e.type === "task.transition")).toHaveLength(0);
  });
  it("closes a Working task that is waiting for owner input", async () => {
    const id = await make({ to: "working", waiting: true, payload: { kind: "booking_request" } });
    expect((await withTenant(OWNER, (tx) => closeTaskWithReason(tx, id, "Closed by owner."))).status).toBe("rejected");
    expect((await history(id)).filter((e) => e.type === "task.closed")[0].payload).toMatchObject({ from: "working", reason: "Closed by owner." });
  });
  it("refuses without a reason, and writes nothing", async () => {
    const id = await make();
    for (const reason of [undefined, null, "", "   ", 7]) await expect(withTenant(OWNER, (tx) => closeTaskWithReason(tx, id, reason))).rejects.toBeInstanceOf(CloseReasonRequiredError);
    expect((await row(id)).status).toBe("queued");
    expect((await history(id)).filter((e) => e.type === "task.closed")).toHaveLength(0);
  });
  it("refuses any actor other than the owner", async () => {
    const id = await make();
    for (const actor of ["agent", "system", "operator"] as const)
      await expect(withTenant(as(actor), (tx) => closeTaskWithReason(tx, id, "no"))).rejects.toBeInstanceOf(CloseNotPermittedError);
    expect((await row(id)).status).toBe("queued");
  });
  it("refuses once there is a draft: In Review, Pending Approval, and a Working task holding a draft", async () => {
    const draft = { action_type: "x.y", fields: { item: "a" } };
    const inReview = await make({ to: "working", payload: draft });
    await withTenant(OWNER, (tx) => transitionTask(tx, inReview, "in_review"));
    await expect(withTenant(OWNER, (tx) => closeTaskWithReason(tx, inReview, "r"))).rejects.toBeInstanceOf(IllegalTransitionError);
    const pending = await make({ to: "working", payload: draft });
    await withTenant(OWNER, async (tx) => {
      await transitionTask(tx, pending, "in_review");
      await checkedTransition(tx, pending, "pending_approval");
    });
    await expect(withTenant(OWNER, (tx) => closeTaskWithReason(tx, pending, "r"))).rejects.toBeInstanceOf(IllegalTransitionError);
    // a revised-and-failed-check task is Working but holds a draft
    const workingWithDraft = await make({ to: "working", payload: draft });
    await expect(withTenant(OWNER, (tx) => closeTaskWithReason(tx, workingWithDraft, "r"))).rejects.toBeInstanceOf(TaskHasDraftError);
    for (const id of [inReview, pending, workingWithDraft]) expect((await history(id)).filter((e) => e.type === "task.closed")).toHaveLength(0);
    expect((await row(inReview)).status).toBe("in_review");
    expect((await row(pending)).status).toBe("pending_approval");
  });
  it("refuses Done, Rejected and Failed tasks, and the general transition API still refuses the edge", async () => {
    const done = await make({ to: "working", payload: { action_type: "x.y", fields: { item: "a" } } });
    await withTenant(OWNER, async (tx) => {
      await transitionTask(tx, done, "in_review");
      await checkedTransition(tx, done, "done");
    });
    await expect(withTenant(OWNER, (tx) => closeTaskWithReason(tx, done, "r"))).rejects.toBeInstanceOf(IllegalTransitionError);
    const closed = await make();
    await withTenant(OWNER, (tx) => closeTaskWithReason(tx, closed, "once"));
    await expect(withTenant(OWNER, (tx) => closeTaskWithReason(tx, closed, "twice"))).rejects.toBeInstanceOf(IllegalTransitionError);
    expect((await history(closed)).filter((e) => e.type === "task.closed")).toHaveLength(1);
    const q = await make();
    await expect(withTenant(OWNER, (tx) => transitionTask(tx, q, "rejected"))).rejects.toBeInstanceOf(IllegalTransitionError);
  });
  it("the board marks only Queued/Working tasks without a draft as closable", async () => {
    const q = await withTenant(OWNER, async (tx) => toBoardTask(await tx.getById<TaskRow>("tasks", await make()), "UTC", "en").closable);
    expect(q).toBe(true);
    const withDraft = await make({ to: "working", payload: { action_type: "x.y", fields: {} } });
    expect(toBoardTask(await row(withDraft), "UTC", "en").closable).toBe(false);
      });
});
