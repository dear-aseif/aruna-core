import { createHash } from "node:crypto";
import { z } from "zod";
import { withTenant, type Caller, type TenantTx } from "../dal";
import { storeBriefing } from "../briefings/store";
import { recordCheckerResult } from "../audit";
import { rejectTask } from "../approvals/service";
import { getActivePlaybook, type PlaybookCore } from "../playbook";
import { CORE_SECTION_IDS, DEFAULT_BRIEFING_TIME, localMoment, previousDate, sectionsForPack, type SectionContext } from "../routines";
import { DEFAULT_APPROVAL_EXPIRY_MINUTES, createTaskTx, expireTaskIfOverdue, transitionTask, TASK_ORIGINS, type TaskRow } from "../tasks";

/**
 * Seed history (task 14.2, founder decision B). Writes a small, deterministic, believable history for
 * one tenant: tasks that reached a terminal state on past business days, and archived briefings for
 * past business days. Everything goes through the application's own paths (task operations, the state
 * machine, the approval gate's reject, the expiry routine, `storeBriefing`) on tenant-bound
 * transactions, so every row has the audit entries the real flow writes. No raw SQL touches status,
 * audit or another tenant.
 *
 * WINDOW. The HISTORY_DAYS days before the tenant's local today; today is never written (the live
 * cron generates today's briefing and today's tasks are live work).
 *
 * TASKS. For each past day the business was open (Playbook hours), 1 to 3 tasks (per the pack's
 * history file) ending Done, Rejected (with a reason) or Expired, picked by a hash of the key, never by
 * a random source. MATCHING KEY: `payload.seed_history_key` = `<tenant key>:<YYYY-MM-DD>:<n>`.
 * An existing key is never recreated and never edited (except to finish an interrupted run).
 *
 * BRIEFINGS. For each past open day, one briefing for that schedule date. MATCHING KEY: the archive's
 * own unique (tenant, date): an existing row, seeded or live, is never rewritten. Facts: the real
 * `core.yesterday_outcomes` collector run for that date, and the Pending Approval facts as of the
 * briefing instant (tasks created by then and still pending). Pack sections are NOT written: they
 * report the current stock / current requests, which would disagree with a past date.
 *
 * FIDELITY GUARD. A briefing already stored for day X+1 never saw tasks added to day X afterwards, so
 * new tasks are not seeded for day X when X+1 already has a briefing.
 *
 * TIMESTAMPS. Business rows (tasks.created_at/updated_at/approval_expires_at, briefings.created_at)
 * carry plausible times on their day in the business timezone. Audit entries are append-only and keep
 * the real time the seed ran; their payloads say so (`source: "seed_history"`).
 */
export const HISTORY_DAYS = 14;
export const HISTORY_ACTOR_ID = "seed-history";
export const HISTORY_SOURCE = "seed_history";
export const HISTORY_AUDIT_TYPE = "seed.history_written";
export const HISTORY_KEY_FIELD = "seed_history_key";
const HISTORY_OUTCOMES = ["done", "rejected", "expired"] as const;
type Outcome = (typeof HISTORY_OUTCOMES)[number];

const item = z.strictObject({
  title: z.string().trim().min(1).max(200),
  origin: z.enum(TASK_ORIGINS),
  reasons: z.array(z.string().trim().min(1)).min(1).optional(),
});
const bucket = z.strictObject({ weight: z.number().int().min(1).max(100), items: z.array(item).min(1) });
const specSchema = z
  .strictObject({
    note: z.string().optional(),
    agent: z.string().trim().min(1),
    perDay: z.strictObject({ min: z.number().int().min(0).max(5), max: z.number().int().min(1).max(5) }).refine((p) => p.min <= p.max),
    outcomes: z.strictObject({ done: bucket, rejected: bucket, expired: bucket }),
  })
  .refine((s) => s.outcomes.rejected.items.every((i) => i.reasons), { message: "every rejected item needs reasons", path: ["outcomes", "rejected"] });
export type HistorySpec = z.infer<typeof specSchema>;

export function parseHistorySpec(raw: unknown): HistorySpec {
  const r = specSchema.safeParse(raw);
  if (!r.success) throw new Error(`invalid history file: ${r.error.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; ")}`);
  return r.data;
}

/** Deterministic integer from a key (first 4 bytes of its SHA-256). */
export function rnd(key: string): number {
  return createHash("sha256").update(key).digest().readUInt32BE(0);
}

export function addDays(date: string, n: number): string {
  const d = new Date(`${date}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + n);
  return d.toISOString().slice(0, 10);
}
const DAY_NAMES = ["sun", "mon", "tue", "wed", "thu", "fri", "sat"] as const;
/** The calendar day's weekday name as the Playbook writes it. A date is a calendar day; no timezone applies. */
export function weekdayOf(date: string): (typeof DAY_NAMES)[number] {
  return DAY_NAMES[new Date(`${date}T00:00:00Z`).getUTCDay()];
}
const minutes = (hhmm: string) => Number(hhmm.slice(0, 2)) * 60 + Number(hhmm.slice(3, 5));

export interface PlannedTask {
  key: string;
  date: string;
  outcome: Outcome;
  title: string;
  origin: (typeof TASK_ORIGINS)[number];
  agent: string;
  reason?: string;
  /** Seconds after local midnight of `date`. */
  createdSec: number;
  /** Seconds after creation when the task last changed (its terminal state). */
  endedAfterSec: number;
  /** Seconds after creation when the task entered Pending Approval; deadline = that + expiry. Null for Done. */
  deadlineAfterSec: number | null;
}

/** The tasks planned for one past day. Pure and deterministic: the same (tenant key, date, spec, hours) always plans the same. */
export function planDay(spec: HistorySpec, tenantKey: string, date: string, hours: { open: string; close: string }, expiryMinutes: number): PlannedTask[] {
  const openMin = minutes(hours.open);
  const closeMin = minutes(hours.close);
  const n = spec.perDay.min + (rnd(`${tenantKey}:${date}:count`) % (spec.perDay.max - spec.perDay.min + 1));
  const total = HISTORY_OUTCOMES.reduce((s, o) => s + spec.outcomes[o].weight, 0);
  const out: PlannedTask[] = [];
  for (let i = 0; i < n; i++) {
    const key = `${tenantKey}:${date}:${i}`;
    let roll = rnd(`${key}:outcome`) % total;
    let outcome: Outcome = "done";
    for (const o of HISTORY_OUTCOMES) {
      if (roll < spec.outcomes[o].weight) {
        outcome = o;
        break;
      }
      roll -= spec.outcomes[o].weight;
    }
    const items = spec.outcomes[outcome].items;
    const it = items[(rnd(`${key}:item`) + i) % items.length];
    const startMin = openMin + 20 + i * 90 + (rnd(`${key}:start`) % 30);
    if (startMin + 45 > closeMin) continue; // keep every task inside opening hours
    const pendingAfter = 120; // enters Pending Approval two minutes after creation
    let endedAfterSec: number;
    let deadlineAfterSec: number | null = null;
    if (outcome === "done") endedAfterSec = (4 + (rnd(`${key}:len`) % 17)) * 60;
    else {
      deadlineAfterSec = pendingAfter + expiryMinutes * 60;
      endedAfterSec = outcome === "rejected" ? pendingAfter + (3 + (rnd(`${key}:len`) % 8)) * 60 : deadlineAfterSec + 30;
    }
    out.push({
      key,
      date,
      outcome,
      title: it.title,
      origin: it.origin,
      agent: spec.agent,
      reason: outcome === "rejected" ? it.reasons![rnd(`${key}:reason`) % it.reasons!.length] : undefined,
      createdSec: startMin * 60 + (rnd(`${key}:sec`) % 60),
      endedAfterSec,
      deadlineAfterSec,
    });
  }
  return out;
}

/** The days the history covers: the HISTORY_DAYS before `today`, oldest first, never today. */
export function windowDates(today: string): string[] {
  return Array.from({ length: HISTORY_DAYS }, (_, i) => addDays(today, i - HISTORY_DAYS));
}
function hoursFor(playbook: PlaybookCore, date: string) {
  return playbook.hours.find((h) => h.day === weekdayOf(date)) ?? null;
}

export interface HistoryResult {
  from: string;
  to: string;
  tasksInserted: number;
  tasksExisting: number;
  /** Interrupted tasks advanced or timestamps converged on a re-run (0 on a clean second run). */
  tasksCompleted: number;
  /** Days skipped because a briefing for the following day already exists (see FIDELITY GUARD). */
  tasksSkippedDays: number;
  briefingsInserted: number;
  briefingsExisting: number;
}

interface Existing {
  id: string;
  status: string;
}

async function advanceToDecision(tx: TenantTx, plan: PlannedTask, taskId: string): Promise<void> {
  for (;;) {
    const t = await tx.getById<TaskRow>("tasks", taskId);
    const s = t.status;
    if (s === "queued") await transitionTask(tx, taskId, "working", { reason: HISTORY_SOURCE });
    else if (s === "working") await transitionTask(tx, taskId, "in_review", { reason: HISTORY_SOURCE });
    else if (s === "in_review") {
      const route = plan.outcome === "done" ? "done" : "pending_approval";
      await recordCheckerResult(tx, taskId, { stage: "deterministic", outcome: "pass", revision: t.payload_revision, route, source: HISTORY_SOURCE });
      await transitionTask(tx, taskId, route, { reason: HISTORY_SOURCE });
    } else if (s === "pending_approval" && plan.outcome === "expired") {
      // Make the deadline pass, then expire through the real routine (state machine + action cancellers + audit).
      await tx.query("update tasks set approval_expires_at = clock_timestamp() - interval '1 second' where id = $1", [taskId]);
      await expireTaskIfOverdue(tx, taskId);
    } else return;
  }
}

/** Set the business timestamps of a terminal history task to its planned times. True when something changed. */
async function convergeTimes(tx: TenantTx, plan: PlannedTask, taskId: string, timeZone: string): Promise<boolean> {
  const rows = await tx.query(
    `update tasks set created_at = x.t,
            updated_at = x.t + make_interval(secs => $5::float8),
            approval_expires_at = case when $6::float8 is null then null else x.t + make_interval(secs => $6::float8) end
       from (select (($2::date)::timestamp + make_interval(secs => $3::float8)) at time zone $4 as t) x
      where tasks.id = $1
        and (tasks.created_at is distinct from x.t
          or tasks.updated_at is distinct from x.t + make_interval(secs => $5::float8)
          or tasks.approval_expires_at is distinct from (case when $6::float8 is null then null else x.t + make_interval(secs => $6::float8) end))
      returning tasks.id`,
    [taskId, plan.date, plan.createdSec, timeZone, plan.endedAfterSec, plan.deadlineAfterSec],
  );
  return rows.length > 0;
}

const TERMINAL = ["done", "rejected", "expired"];

/** Pending Approval facts as of the briefing instant: tasks created by then and still pending. Same shape as the live collector. */
async function pendingAsOf(tx: TenantTx, at: Date) {
  const tasks = await tx.query<{ id: string; title: string; approval_expires_at: string | null }>(
    "select id, title, approval_expires_at from tasks where status = 'pending_approval' and created_at <= $1 order by approval_expires_at nulls last, id",
    [at],
  );
  return { count: tasks.length, tasks };
}

/** The wall-clock moment `time` on `date` in `timeZone`, plus `plusSec` seconds, as an instant. */
async function instantAt(tx: TenantTx, date: string, time: string, timeZone: string, plusSec: number): Promise<Date> {
  const r = await tx.query<{ t: Date }>(
    "select ((($1::date)::timestamp + $2::time + make_interval(secs => $3::float8)) at time zone $4) as t",
    [date, time, plusSec, timeZone],
  );
  return r[0].t;
}

/**
 * Write the tenant's seed history. Idempotent: a second run on the same local day inserts nothing and
 * writes no audit entry. `opts.now` is for tests.
 */
export async function seedHistory(tenantId: string, tenantKey: string, spec: HistorySpec, opts: { now?: Date } = {}): Promise<HistoryResult> {
  const seed: Caller = { tenantId, actor: "system", actorId: HISTORY_ACTOR_ID };

  // Phase 0: plan from the tenant's own Playbook and clock.
  const base = await withTenant(seed, async (tx) => {
    const playbook = await getActivePlaybook(tx);
    const now = opts.now ?? (await tx.query<{ n: Date }>("select clock_timestamp() as n"))[0].n;
    const owner = await tx.maybeOne<{ user_id: string }>("select user_id from profiles where role = 'owner'");
    const briefed = await tx.query<{ d: string }>("select to_char(date, 'YYYY-MM-DD') as d from briefings");
    const seeded = await tx.query<{ k: string }>("select payload->>'seed_history_key' as k from tasks where payload->>'seed_history_key' is not null");
    return { playbook, today: localMoment(now, playbook.business.timezone).date, owner: owner?.user_id ?? null, briefed: new Set(briefed.map((b) => b.d)), seeded: new Set(seeded.map((s) => s.k)) };
  });
  const { playbook, today } = base;
  const timeZone = playbook.business.timezone;
  const expiryMinutes = playbook.thresholds.approvalExpiryMinutes ?? DEFAULT_APPROVAL_EXPIRY_MINUTES;
  const days = windowDates(today);
  const result: HistoryResult = { from: days[0], to: days[days.length - 1], tasksInserted: 0, tasksExisting: 0, tasksCompleted: 0, tasksSkippedDays: 0, briefingsInserted: 0, briefingsExisting: 0 };

  // Phase 1: tasks, one past business day at a time.
  for (const date of days) {
    const hours = hoursFor(playbook, date);
    if (!hours) continue; // closed day: no tasks
    const plans = planDay(spec, tenantKey, date, hours, expiryMinutes);
    const fresh = plans.filter((p) => !base.seeded.has(p.key));
    // A briefing stored for the next day never saw tasks added to this day later: do not add any.
    if (fresh.length === plans.length && plans.length > 0 && base.briefed.has(addDays(date, 1))) {
      result.tasksSkippedDays++;
      continue;
    }
    for (const plan of plans) {
      const created = await withTenant(seed, async (tx) => {
        const found = await tx.maybeOne<Existing>("select id, status from tasks where payload->>'seed_history_key' = $1", [plan.key]);
        if (found) return { id: found.id, status: found.status, inserted: false };
        const task = await createTaskTx(tx, { title: plan.title, origin: plan.origin, agent: plan.agent, payload: { kind: HISTORY_SOURCE, [HISTORY_KEY_FIELD]: plan.key } });
        return { id: task.id, status: task.status as string, inserted: true };
      });
      let changed = false;
      if (!TERMINAL.includes(created.status) && created.status !== "failed") {
        await withTenant(seed, (tx) => advanceToDecision(tx, plan, created.id));
        changed = true;
        if (plan.outcome === "rejected") {
          const status = await withTenant(seed, async (tx) => (await tx.getById<TaskRow>("tasks", created.id)).status);
          if (status === "pending_approval") {
            if (!base.owner) throw new Error("seed history needs the tenant's owner profile to record rejections");
            await rejectTask({ tenantId, actor: "owner", actorId: base.owner }, created.id, plan.reason);
          }
        }
      }
      const fixed = await withTenant(seed, async (tx) => {
        const t = await tx.getById<TaskRow>("tasks", created.id);
        return TERMINAL.includes(t.status) ? convergeTimes(tx, plan, created.id, timeZone) : false;
      });
      if (created.inserted) result.tasksInserted++;
      else {
        result.tasksExisting++;
        if (changed || fixed) result.tasksCompleted++;
      }
    }
  }

  // Phase 2: briefings, one past business day at a time, in one transaction. Existing rows are never touched.
  const briefingTime = playbook.schedule?.briefingTime ?? DEFAULT_BRIEFING_TIME;
  await withTenant(seed, async (tx) => {
    const have = new Set((await tx.query<{ d: string }>("select to_char(date, 'YYYY-MM-DD') as d from briefings")).map((b) => b.d));
    for (const date of days) {
      if (!hoursFor(playbook, date)) continue;
      if (have.has(date)) {
        result.briefingsExisting++;
        continue;
      }
      const at = await instantAt(tx, date, briefingTime, timeZone, 5 + (rnd(`${tenantKey}:${date}:briefing`) % 50));
      const ctx: SectionContext = { scheduleDate: date, previousDate: previousDate(date), timezone: timeZone, pack: playbook.pack, playbook };
      const yesterday = sectionsForPack(playbook.pack).find((s) => s.id === CORE_SECTION_IDS.yesterdayOutcomes);
      if (!yesterday) throw new Error("the core yesterday-outcomes section is not registered");
      const sections = [
        { id: CORE_SECTION_IDS.yesterdayOutcomes, facts: await yesterday.collect(tx, ctx) },
        { id: CORE_SECTION_IDS.pendingApprovals, facts: await pendingAsOf(tx, at) },
      ];
      const stored = await storeBriefing(tx, { scheduleDate: date, sections }, { createdAt: at });
      if (stored.created) result.briefingsInserted++;
      else result.briefingsExisting++;
    }
    if (result.tasksInserted + result.tasksCompleted + result.briefingsInserted > 0) {
      await tx.audit(HISTORY_AUDIT_TYPE, { source: HISTORY_SOURCE, from: result.from, to: result.to, tasks_inserted: result.tasksInserted, briefings_inserted: result.briefingsInserted });
    }
  });
  return result;
}
