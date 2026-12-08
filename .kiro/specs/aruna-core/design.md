# Design Document — Aruna Core

**Project:** Aruna Core — one AI agent skeleton for small businesses, proven by two applications
**Competition:** Kiroween 2026 (Devpost) · Category: **Skeleton Crew** · Bonus claimed: Best Startup Project
**Status:** APPROVED v1.4 — Gate 2 PASSED 19 Nov 2026 (founder verdict: PASS all). Amended to v1.4 on 19 Nov 2026: the accepted findings of the GPT-6.1 Sol spec review (amendments #1–22, #25, #29) were applied per the founder's PASS on Elsa's evaluation of that review. Stack (AWS Activate), framework + mobile path, and build account (Google sign-in, Kiroween credits) decided by the founder, 19 Nov 2026. Amended to v1.5 on 5 Dec 2026 (amendment #9, founder-approved) and to v1.6 on 7 Dec 2026 (amendment #31, founder-approved: question translator layer), and to v1.7 on 8 Dec 2026 (amendment #32, founder-approved: tenant born from chat). `requirements.md` is unchanged by all three.
**Companion documents:** `requirements.md` (Gate 1: PASSED 18 Nov 2026, unchanged) · `tasks.md` (Gate 3, next)

---

## Overview

Aruna Core is a multi-tenant web application in which a single codebase becomes a working business application purely by loading a tenant's **Playbook**. The design has three layers:

1. **Core (the skeleton)** — tenancy and data separation, Playbook loading and validation, the owner workspace, chat with the Maestro and Specialist Agents, the task pipeline with Checker and Approval Gates, the append-only Audit Log, the daily Briefing routine, data export, and a provider-agnostic Model Gateway.
2. **Vertical Packs** — small domain modules plugged into the core: the **Services Pack** (treatments + bookings, for Denana) and the **Retail Pack** (variants + stock + purchase orders, for Toko Seragam). A pack contributes entities, deterministic checks, routines, and briefing sections; it never re-implements pipeline, approval, or audit behaviour.
3. **Playbooks** — one configuration document per tenant (business profile, catalog, hours, thresholds, templates, active pack, assistant display name). Two Playbooks ship with the project: Denana and Toko Seragam.

Every agent output travels the same road: **Agent → Task → Checker → (Approval Gate if external or money-adjacent) → Done**, with the Audit Log recording each step. The AI model proposes; deterministic rules and the owner dispose. In particular, no payment state ever changes on a model's say-so (constraint C3).

This design also settles, at design level, the three architecture questions carried over from the founder's 7 Nov 2026 session: (1) tenant data separation — §2.1 and §3; (2) data export on tenant exit — §2.9; (3) online/offline relationship — §2.10 (design only; offline synchronisation is out of scope for this slice per the requirements).

## Architecture

```mermaid
flowchart TB
    subgraph Client["Client — Next.js PWA (mobile-first)"]
        WS["Owner workspace<br/>(task board, chat, briefings, settings)"]
        INTAKE["Public booking intake page<br/>(per-tenant slug)"]
    end

    subgraph Server["Server — Next.js (AWS Lightsail)"]
        DAL["Data Access Layer<br/>(tenant scope enforced on every query)"]
        PIPE["Task Pipeline<br/>(state machine + expiry sweep)"]
        CHK["Checker<br/>(deterministic rules, then model review)"]
        AGENTS["Agent Runtime<br/>(Maestro + Specialist Agents)"]
        GW["Model Gateway<br/>(provider-agnostic interface)"]
        ROUTINE["Routine Engine<br/>(briefings, stock checks, expiry)"]
        EXPORT["Export Service"]
    end

    subgraph Data["Data — PostgreSQL (Lightsail managed database)"]
        DB[("Tenant-partitioned tables<br/>+ Row-Level Security")]
        AUDIT[("Audit Log<br/>(append-only)")]
    end

    subgraph Providers["Model providers"]
        BEDROCK["Amazon Bedrock<br/>(default adapter)"]
        OTHER["Further adapters<br/>(same interface)"]
    end

    WS --> DAL
    INTAKE --> DAL
    AGENTS --> PIPE
    PIPE --> CHK
    CHK --> GW
    AGENTS --> GW
    GW --> BEDROCK
    GW -.-> OTHER
    ROUTINE --> PIPE
    DAL --> DB
    PIPE --> AUDIT
    CHK --> AUDIT
    EXPORT --> DB
```

### Technology decisions (settles Open Item 1 of the requirements)

| Concern | Decision | Why |
|---|---|---|
| Framework | Next.js (App Router, TypeScript) as an installable PWA | One codebase for UI + server logic; mobile-first owner experience; blueprint default |
| Database | PostgreSQL (AWS Lightsail managed database) | Tenant partitioning + Row-Level Security in the database itself; paid from the owned AWS Activate credit pool ($5,100, valid to Nov 2028) rather than an unowned free tier |
| Auth | Application-level credentials auth (Auth.js credentials provider; database sessions; passwords hashed with argon2id in PostgreSQL) | One owner account per tenant in this slice (Open Item 2); evaluator accounts are seeded, credentials documented only in the submission (R11.3); no external auth service to provision; database sessions make session revocation real (§2.9) |
| Hosting | AWS Lightsail (application instance + system cron) | Paid from the owned AWS Activate pool — the same account already running production n8n, Bedrock, and the budget kill-switch; no free-tier pause or cron-frequency limits; system cron drives the Routine Engine and the approval-expiry sweep |
| Model access | Model Gateway with an Amazon Bedrock adapter as default | Brains already validated by PahamAI's Tier-1/2/3 batteries run on Bedrock; per-tenant provider/model stays configurable (R10) |
| Validation | Schema validation (Zod) for Playbooks and agent outputs | Activation refuses incomplete Playbooks with an exact missing-field list (R2.3); agent output is never trusted unparsed |
| Testing | Vitest (unit + property-style tests) and Playwright (end-to-end smoke) | Correctness properties in §4 map to these tests |

**Auth and operations contract (minimum, binding; amendment #29).** Auth.js runs with the credentials provider and **database sessions** (not stateless tokens), so revoking a session actually ends it — deactivation depends on this (§2.9). Passwords are hashed with **argon2id**; plaintext or reversible storage is forbidden. Accounts are **provisioned by seeding/operator action only** — there is no self-serve signup in this slice; evaluator and owner accounts are created by the seed script or an operator, and operator accounts are provisioned the same way (§2.9). The runtime configuration is a fixed environment contract: database connection strings per role (migration owner, application runtime, service/routine — §2.1), the Auth.js secret, the Bedrock adapter configuration (`BEDROCK_REGION`, `BEDROCK_MODEL_ID`, and the optional `BEDROCK_FALLBACK_MODEL_ID`), and the cron secret. **Cron/routine invocation is never public:** scheduler endpoints accept only calls carrying the cron secret header or originating from localhost on the instance.

### Client separation and the mobile path

**Architectural rule (binding on all build tasks):** every business behaviour lives behind the server-side boundary — the Data Access Layer, the task pipeline, the Checker, the Approval Gate, and the Model Gateway. The web UI is *one client* of that boundary; no business rule may exist only in UI code, and every UI action maps to a server operation that any future client could call. This keeps the platform's value (tenancy, pipeline, safety gates, Playbooks) independent of any screen technology.

**Framework decision (founder, 19 Nov 2026):** this slice is built in Next.js. The alternatives were weighed explicitly: Expo / React Native (one codebase for web + iOS + Android, but a new toolchain mid-sprint and a heavier web result for a data-dense workspace) and Flutter (a different language; nothing of the existing TypeScript stack carries over). Next.js was chosen because the competition is judged on a live web application used from a phone, the founder's existing products already run on the same TypeScript / Next.js stack, and the sprint leaves no room for a toolchain learning curve. The accepted cost: a future native client means rebuilding the screen layer — never the backend.

**Mobile path (post-competition, in order):**
1. **PWA (this slice)** — installable from the browser; mobile-first workspace.
2. **Capacitor wrapper** — the same web build packaged as store applications for Android and iOS, with no rebuild.
3. **React Native client (only if proven necessary)** — a native client against the same server API, reusing tenancy, pipeline, Checker, gateway, and Playbooks unchanged; TypeScript skills and types carry over from the web build.

---

## Components and Interfaces

### 2.1 Tenancy and the Data Access Layer

Multi-tenancy uses a **shared schema with a tenant discriminator**: every business table carries `tenant_id`, and Postgres **Row-Level Security (RLS)** policies restrict every row to the tenant bound to the caller's session. The caller's tenant is resolved server-side from their profile record — never from client-supplied parameters — and is applied to the database session (`SET LOCAL app.tenant_id`) so the policies enforce it on every query.

Rules that make separation structural rather than conventional:

- All application data access goes through the **Data Access Layer (DAL)**. The DAL resolves the caller's tenant once per request and scopes every query by it. UI components and agents never query the database directly.
- A request that references a record belonging to another tenant is refused (not found / forbidden) and an Audit Log entry of type `security.cross_tenant_attempt` is written under the *caller's* tenant (R1.3).
- Server-side routines (briefing, stock check, expiry sweep) run with a privileged database role that bypasses RLS; they therefore iterate tenants explicitly and write each tenant's records inside that tenant's scope, one tenant at a time. This is the only code path allowed to hold the service role, and it never mixes two tenants' data in one operation.
- The public intake page (§2.8) is the single unauthenticated write path: it may only create a booking-request Task for the tenant identified by the page slug, and it can read nothing.

**Transaction contract (amendment #2).** The DAL is a **single transaction wrapper**, not a collection of scoped queries. Every unit of work runs as: resolve the caller → open one transaction → bind the tenant with a parameterised `SET LOCAL app.tenant_id` inside that transaction → run every query on that same transaction handle → commit or roll back as one. A tenant context can therefore never leak across pooled connections or apply to only some queries of a request. If no tenant context can be established, the wrapper **fails closed**: no query runs at all.

**Database role contract (amendment #3).** Three database roles exist, and no role is shared between purposes:

- **Migration owner** — owns the schema and runs migrations only; the application never connects with it at runtime.
- **Application runtime** — a non-owner role with **no `BYPASSRLS`**. All business tables enable **FORCE ROW LEVEL SECURITY**, so policies bind every access through this role, with no owner exception.
- **Service/routine role** — the only role that bypasses RLS, held only by the server-side routine code path above; it iterates tenants explicitly, one at a time.

The two bootstrap lookups that must happen before a tenant context exists are narrow, documented exceptions, not general queries: the **profile lookup** at sign-in (returns only the caller's own tenant binding) and the **slug lookup** for the public intake (returns only the tenant id and public intake data for that slug, §2.8). Tenant-isolation tests must run connected as the **application runtime role** — passing tests under the migration owner prove nothing.

### 2.2 Playbook service

A Playbook is a versioned JSON document stored per tenant (`playbooks` table: one active version per tenant). Loading and activation flow:

1. Parse the document and validate it against the core schema plus the active pack's schema (required catalog shape, thresholds, templates, hours).
2. If any required field is missing or invalid, activation is **refused** and the service returns the exact list of missing/invalid fields (R2.3). The tenant stays inactive; no partial activation exists.
3. On success, the Playbook becomes the tenant's active configuration and seeds the tenant's records: catalog, hours, thresholds, templates, and pack are read from it — so switching the Playbook switches the application the owner sees, with no code change (R2.2).

**Source of truth (amendment #22).** The Playbook is the **initial seed and template**, not a live overlay. Once activation has seeded them, the **database records are authoritative**: catalog rows, stock counts, and settings are what runtime reads, and owner edits to them are the truth from then on. The assistant's display name is owned by `settings` (§3) — the Playbook supplies only its initial value. Re-activation or switching a Playbook therefore follows an explicit merge rule: validate the new Playbook, then seed only what is missing; **activation never silently overwrites owner-edited records** (catalog edits, stock, settings). A conflicting re-activation is surfaced to the owner, not applied over their data.

The two shipped Playbooks (Denana, Toko Seragam) live in the repository under `/playbooks` and are loaded by the seed script, so a fresh clone reproduces both applications exactly (R11.1, R11.2).

### 2.3 Task pipeline

A Task is the single unit of agent work. Its lifecycle is a state machine enforced in one server module — the only place allowed to change a task's status:

```mermaid
stateDiagram-v2
    [*] --> Queued
    Queued --> Working
    Working --> InReview: agent output ready
    InReview --> PendingApproval: checker passed, approval required
    InReview --> Done: checker passed, no approval required
    InReview --> Working: anomaly flagged (needs rework)
    PendingApproval --> Done: owner approves (action executes)
    PendingApproval --> Rejected: owner rejects
    PendingApproval --> Expired: expiry reached (default 15 min)
    PendingApproval --> InReview: draft revised (gate ruling 6.3)
    Working --> Failed: provider failure / unrecoverable error
    InReview --> Failed: failure after bounded rework
    Rejected --> [*]
    Expired --> [*]
    Done --> [*]
    Failed --> [*]
```

- Every transition writes an Audit Log entry (actor, from-state, to-state, timestamp).
- **Amendment (gate ruling 6.3, 20 Nov 2026): `PendingApproval → InReview` on draft revision.** Revising the draft of a Pending Approval task moves it back to In Review in the same transaction that increments the revision, voids the previous Checker result and pending approval, and clears `approval_expires_at`; the transition is audited with reason `draft_revised`. This edge is reachable **only** from the draft-revision path; the general transition API refuses it. After a fresh Checker pass the task re-enters Pending Approval with a fresh expiry. Revising a terminal task is still refused.
- **Amendment (founder ruling, 2 Dec 2026, task 14.4): owner "close with reason" for tasks with no draft.** A task in **Queued** or **Working** that has **no draft yet** (no action type attached to its payload) can be closed by the owner, landing on **Rejected**. The operation is owner-only, **requires a non-empty reason**, and writes exactly one `task.closed` audit entry (from, to, reason; the owner as actor) in the same transaction as the status change. It is a dedicated edge like retry and stale recovery: the general transition API refuses `queued/working -> rejected`, and only the pipeline module takes it. Once a task has a draft (In Review / Pending Approval) the approve/reject machinery governs and this operation refuses; Done, Rejected, Expired and Failed tasks are refused too. The board offers the action only on tasks the server marks closable.
- **Amendment (founder ruling, 2 Dec 2026, task 14.4): the stale-attempt sweep skips a Working task that is waiting for owner input.** A Working task whose current attempt ended in the needs-input state (the last attempt marker in its audit trail is `needs_owner_input`, not a newer `attempt_started`) is waiting, not crashed; the sweep leaves it untouched. Only a stale Working attempt with no waiting marker is requeued, under the unchanged recovery caps.
- **Failed is a first-class terminal status (amendment #1).** A task whose execution fails — provider failure, malformed output past the retry bound, or rework exhausted (§2.7) — ends in **Failed**: terminal, visible on the board like any other end state, and carrying the recorded error on the task. Failure transitions are reachable from Working and InReview. A Failed task is never silently retried by the system; the **owner may retry it manually**, which records a new execution attempt and returns the task to Queued — the retry and its outcome are audited like any other transition.
- **Audit is atomic with the mutation it records (amendment #5).** A business change and its Audit Log entry commit in the **same database transaction** — both or neither; there is no state in which a mutation exists without its audit entry, or an audit entry claims a mutation that rolled back. Model calls sit outside the database transaction, so they use two separate audit events: an **attempt** event when the call is made and an **outcome** event (usage / failure) when it returns (§2.7).
- **Executor (amendment #14).** There is no separate queue platform in this slice: agent execution runs **inside the request that creates the task** (owner command, intake submission, or routine tick), and every execution attempt is recorded in the Audit Log (attempt start and outcome, linked to the task). A task left in Working by an interrupted execution is recovered by the per-minute cron sweep: a Working task whose attempt has gone stale is returned to Queued for a fresh attempt or, past the failure bound, marked Failed — it never hangs invisibly.
- A task card shows: responsible agent, origin (`routine` | `maestro` | `direct` | `intake`), current status, and its check and approval history (R3.3).
- **Approval expiry** is enforced two ways: a per-minute sweep (system cron on the Lightsail instance) cancels any task whose `approval_expires_at` has passed, and a lazy check applies the same rule whenever a Pending Approval task is read or acted on — so expiry is correct even if the sweep is delayed (R5.4). Expiry cancels the *action*; the task remains visible as Expired. The comparison is explicit and race-free (amendment #8): a task is expired when `approval_expires_at <= now()`, evaluated with **database time inside the same atomic operation** that would approve or execute it (§2.5) — approval and expiry can never both win, and once a task is Expired, **no code path can execute its action**.

### 2.4 Checker

The Checker runs on every agent output before it becomes actionable (R5.1), in a fixed order. Its scope is stated precisely (amendment #10): the Checker gates **executable drafts** — outputs that would change records or be sent. Maestro answers and Briefing summaries are not executable actions and do **not** run through a second Checker pipeline; they are secured by construction instead — their facts come only from typed query results (§2.6, §2.11) — plus the Briefing fidelity property (Property 9).

1. **Deterministic checks (pure functions over source records).** Examples: required fields present; numbers in the output equal the numbers in the source records (prices, quantities, PO references); the recipient matches the source record; a booking's slot does not overlap a confirmed booking; a follow-up draft's item/quantity/PO reference match the flagged record. A failed check marks the task with an **anomaly** describing the exact inconsistency and returns it to Working — the output never passes through silently (R5.2).
2. **Model review (via the Model Gateway).** A second-opinion pass for wording and plausibility on outputs that passed step 1. The model review can flag, never approve past a deterministic failure, and never touches payment state (C3).

**Critical facts are rendered, not written (amendment #11).** In any draft the owner sees or approves, the critical facts — numbers, names, recipients, statuses — are **rendered deterministically from the verified structured fields via templates**. Model free text may connect and phrase the surrounding wording, but it may not introduce any business fact that is not present in those verified fields; what the Checker verified is exactly what the owner reads.

### 2.5 Approval Gate

An action requires approval when it would: send a message externally, create a supplier commitment, or touch payment state (R5.3). In this slice external sending is recorded in-app (per Out of Scope), so the gate governs *sendable* drafts, PO follow-up commitments, booking confirmations, and any payment-adjacent state change.

- Approval and rejection are explicit owner actions in the workspace; both record decider and timestamp in the Audit Log (R5.6).
- **Approval binds to an immutable revision (amendment #7).** A task's payload carries a revision number; the Checker result is recorded against that exact revision, and approval executes **that checked revision — nothing else**. Execution is atomic and idempotent under the task's row lock: the status check, deadline check, action execution, transition, and audit entry happen in one transaction, so a double approval (double tap, retry, two tabs) can never execute the action twice. Any change to the draft increments the revision and **voids the previous Checker result and any pending approval** — the revised draft must pass the Checker again before it can be approved.
- The deadline check inside that transaction uses database time (amendment #8, §2.3): an approval that arrives after `approval_expires_at` finds the task Expired and executes nothing.
- Payment states (`paid`, `settled`, `refunded`) are changed **only** by deterministic rules plus an explicit owner approval event — there is no code path by which a model output sets them (R5.5, C3). Refunds additionally always require the owner's decision; the system never executes a refund (Out of Scope: humans execute payments).

### 2.6 Agents and chat

- **Threads:** one Maestro thread per tenant and one thread per active Specialist Agent (Booking for the Services Pack; Stock for the Retail Pack). The assistant's display name comes from `settings` (initialised from the Playbook at activation, §2.2) and is used in chat, briefings, and the workspace; renaming it in settings takes effect immediately everywhere (R4.4, R4.5).
- **Commands:** a message in any thread is handed to the Agent Runtime, which creates or updates a Task and records the command in the Audit Log — the thread of origin does not change the pipeline (R4.2).
- **Maestro answers from live data:** when the owner asks what an agent is doing, the Maestro answers by querying current tasks and audit entries through typed server-side query functions and composing the reply from those results — never from generated text alone (R4.3).
- **Amendment #9 (founder-approved 5 Dec 2026): business-data questions are answered, not tasked.** Supersedes the routing rule of task 8.3/9.4 ("answers in the Maestro thread only; everything else is a command"). Triggering case: "cek stock baju seragam putih LP hari ini tinggal berapa bro?" became a task although the answer is a live fact (stock per size).
  - **R1** Routing is intent-based in every thread: a recognized question is answered in the same thread from live data and creates no task, in the Maestro thread and in specialist threads alike. Commands are unchanged.
  - **R2** New deterministic intents (Indonesian and English, no model): `stock_lookup`, `stock_low`, `price_lookup`, `bookings_today` (confirmed and pending, by the tenant's business date in the Playbook timezone).
  - **R3** Item matching: exact SKU first, then name tokens. Several variants match: one line per variant. No match: a "not found" answer, no task.
  - **R4** Answers are composed deterministically from facts (the `answers.ts` pattern, bilingual from the strings table); no model call. Stock facts come only from the stock-service read path; bookings and prices from pack queries.
  - **R5** The core stays pack-blind. A pack registers its intents through a pack-scoped registration, like briefing sections and Checker rules. The existing registries are keyed to briefing sections, action types and routine steps and do not carry intents, so one new registry (same shape as `registerSectionRenderer` / `registerRoutineStep`) is proposed in the 16.1 report before anything is built.
  - **R6** Clarification fallback (Maestro thread only): a message shaped like a question that no intent recognizes gets a short clarification reply and no task. A message shaped like a command still becomes a task.
  - **R7** Answering a question never creates a task.
  - **Decision A (R6, founder 5 Dec 2026):** "question-shaped" means the message ends with "?" or starts with an interrogative word: apa, berapa, siapa, kapan, di mana, bagaimana, apakah, what, how many, when, where, who, which, is, are, do, can. Anything else is a command.
  - **Decision B (founder 5 Dec 2026):** a recognized intent decides the route first, whatever the sentence form (so "cek stock ..." is answered, not tasked). Sentence form is used only for the R6 clarification fallback.
  - **Seam (R5, approved):** one new registry, `registerQuestionIntent({ pack, id, recognize, answer })`, shaped like `registerRoutineStep` and composed in `src/server/packs/index.ts`. The core calls the active pack's recognizers, then the existing `classifyQuestion`. Stock facts are read through a new read function in the stock service (task 16.4); no stock SQL outside the service. Answers use a thread-independent path; the question and answer are recorded in the same thread.
  - Unchanged: C3, Approval Gate, Checker, command-to-task flow, the existing 8.3 intents, gateway and failover.
- **Amendment #31 (founder-approved 7 Dec 2026): question translator layer.** Extends amendment #9: a business-data question that no deterministic recognizer matches is translated into a registered intent by one model call, instead of ending in clarification. Founder decisions: **A)** a week is Monday to Sunday; **B)** the acceptance threshold is 90%; **C)** the translator runs in the Maestro thread only.
  - **T1** New routing order in the Maestro thread: pack deterministic recognizer, then core classifier, then translator (one model call), then clarification. Model cost is incurred only by a message that would end in clarification today.
  - **T2** Translator input is the owner's message plus the list of registered intents, each with a one-line bilingual description and its closed parameter enum. No tenant data is in the prompt.
  - **T3** Translator output is strict JSON, `{intent: "<pack>.<id>", params}` or `{intent: null}`. Code validates it against the registered intents and their parameter schema; anything outside the schema ends in clarification.
  - **T4** Parameters of existing intents are the match their `answer()` already accepts (today `{text: message}`); new intents use a closed enum. A period becomes a date range in code, from the tenant's business date in the Playbook timezone; a week is Monday to Sunday; every answer header shows the range used.
  - **T5** New intent `services.bookings_range` with `{period: today | tomorrow | this_week | this_month}`, answered deterministically from the booking query. `bookings_today` stays as the fast path.
  - **T6** The call goes through `gatewayForTenant` (Nova Pro primary, Kimi fallback) with routine association `question.translate`, recorded as `model.usage`, under the per-call timeout; a provider failure ends in clarification.
  - **T7** Answering never creates a task. C3 is intact: the translator has no tools, is read-only, and its output is enum-validated.
  - **T8** Cost guard: the translator runs only when the recognizers miss, with one short call per missed question.
  - **T9** Acceptance battery: about 30 natural questions per pack, threshold at least 90% with intent and parameters both correct; every error must end in clarification, never in an answer from the wrong data.
  - **T10** Maestro thread only. Specialist threads are unchanged.
  - Unchanged: C3, Approval Gate, Checker, command-to-task flow, deterministic recognizers and answers of amendment #9, gateway and failover. `requirements.md` is unchanged.
- **Amendment #32 (founder-approved 8 Dec 2026): a tenant is born from chat (Step 3).** An account that signs in without a tenant is taken to one pre-tenant setup thread, where a deterministic question-and-answer flow builds a Playbook draft and, only on explicit owner approval, activates it through the existing activation path. Founder decisions: **A)** an account without a tenant enters the setup thread automatically (self-serve); **B)** the flow is a deterministic question-and-answer machine, with no model; **C)** v1 limit: one account, one tenant.
  - **S1** An account that signs in without a tenant is routed to one pre-tenant setup thread; an account that has a tenant never sees it. The account path uses the existing Auth.js setup.
  - **S2** The flow is a deterministic question-and-answer machine, not a model. The owner picks a business type from the registered packs (Retail, Services). The core then asks ONE question at a time, following the pack's setup schema fragment: business profile (name, time zone), operating hours, assistant name, thresholds, then catalog items one at a time (Services: name, then price, then duration; Retail: name, then variant/SKU, then price) until the owner answers "selesai".
  - **S3** Code validates each answer per field. An invalid answer repeats the same question with a short explanation. A correction ("ubah jam") overwrites the stored answer.
  - **S4** Code assembles the Playbook draft from the answers and validates it with the EXISTING Playbook validator. On rejection the flow shows the list of problem fields and returns to the related question.
  - **S5** A draft summary is shown. A tenant is born only if the owner answers with an explicit approval ("ya, aktifkan"). Without it there is no tenant, no seed, and no effect of any kind; the draft stays stored as a draft.
  - **S6** Activation uses the EXISTING Playbook activation path (tenant, owner, active version, seed records, Maestro thread). Amendment #22 applies in full: after activation the database is authoritative.
  - **S7** Questions and the summary come from the bilingual strings table plus the pack fragment (a new additive field on pack registration, in the pattern of the Group 17 intent descriptions). The flow code holds no hard-coded strings.
  - **S8** Zero model calls on the birth path. No business data is written before activation. A tenant cannot be created for another account. The birth is recorded in the audit log (draft, approval, activation) with the owner as actor.
  - **S9** v1 limits: one account, one tenant; only registered packs; the draft and its answers are stored on the server so the flow can resume across sessions. When in doubt the flow stops at the draft.
  - Unchanged: C3, Approval Gate, Checker, the existing Playbook validator and activation path, tenant isolation, gateway and failover. Accounts keep their Auth.js credentials contract (amendment #29); what becomes self-serve is the tenant, not the account's authentication. `requirements.md` is unchanged.
- **Agent outputs** are structured (schema-validated) drafts attached to their Task; free text is allowed only as the human-readable rendering of a structured draft.

### 2.7 Model Gateway

One interface for all model calls; agent code never imports a provider SDK (R10.1):

```
interface ModelGateway {
  complete(request: {
    tenantId: string               // derived server-side from the execution context — never accepted from client or agent input
    taskId?: string                // the calling Task, when the call belongs to one
    routineContext?: string        // named routine context (e.g. a Briefing run) when there is no Task
    system: string
    messages: Message[]
    responseSchema?: Schema        // when set, output is parsed + validated
  }): Promise<{
    text: string
    parsed?: unknown               // the parsed + validated object, present only when responseSchema was set and parsing succeeded
    usage?: { inputTokens: number; outputTokens: number }
  }>
}
```

**Association is mandatory (amendment #12).** Every Gateway call carries an association — a `taskId`, or a named `routineContext` when the call belongs to a routine rather than a Task — so usage and failures are always attributable to a tenant and a context (R10.3). Structured output is explicit: when `responseSchema` is set, the Gateway parses and validates the output and returns it as `parsed`; a parse or validation failure is a **failed call**, handled by the failure behaviour below — never a silently accepted raw text.

- **Configuration** is per tenant (provider + model), stored with the tenant's settings, with a project default (Bedrock adapter, a validated light model) (R10.2).
- **Usage recording:** every call writes an Audit Log entry of type `model.usage` carrying tenant, task or routine context, provider, model, and token counts when the provider reports them (R10.3). Per amendment #5, the call is preceded by a `model.attempt` audit event and closed by this outcome event.
- **Failure behaviour (amendment #13):** every call has a **per-call timeout**; a timeout is a provider failure, treated exactly like an unreachable provider or an error response. On any failure the calling Task ends in the visible **Failed** state (§2.3) and the failure is audited — the system never substitutes a fabricated result (R10.4). Rework is **bounded**: a task returned to Working (anomaly, malformed output, or a model-review flag) may cycle at most **3 times**; the next failure moves it to Failed instead of looping forever. **Failover (S3 gate fix 14.4):** when `BEDROCK_FALLBACK_MODEL_ID` is set and differs from the primary, a provider failure or timeout of the primary is retried once on the fallback inside the Gateway. Invalid requests and malformed output never fail over. Accounting stays per attempt: the primary writes `model.attempt` and `model.usage` (naming `failed_over_to_model` and not failing the task), the fallback writes its own pair (naming `failover_from_model`); if the fallback also fails the failure surfaces as before and the task fails. The model review call uses the same Gateway call and inherits this. A fake adapter exists **only** in the test environment, is never wired into a deployed configuration, and is labelled as test-only in code.

### 2.8 Vertical packs and the intake

A pack registers: its entities, its deterministic checks, its routines, its briefing section, and its Playbook schema fragment. The core knows nothing pack-specific.

**Services Pack (Denana).** Entities: treatments (from the Playbook catalog: name, duration, price) and bookings. Booking flow:

1. A request arrives with customer name, treatment, requested date/time — via the **public intake page** (per-tenant slug, no login; settles Open Item 3 together with the next point) or via the **"simulate request" action in the workspace**, which evaluators use to try the flow without the public page. Both paths create the identical booking-request Task.

**Public intake contract (amendment #19).** The intake is a narrow, explicitly bounded surface. The slug lookup (§2.1) returns only the tenant's public intake data — business name and its treatment list — and nothing else. Submitted fields are **whitelisted**: customer name, treatment, requested date/time, and an optional note; anything else is discarded. The submitted treatment is validated to belong to that tenant's active Services Pack. Every other task field (tenant, origin, status, agent) is **set by the server**, never taken from the submission. Submissions are size-limited and rate-limited per slug, and responses contain no private data — no booking lists, no task internals, no other customers' information.
2. The Booking agent drafts the confirmation from the Playbook template.
3. The Checker verifies the slot against confirmed bookings: Denana serves one client at a time, so any overlap with a confirmed booking is flagged as an anomaly before the task can reach Pending Approval (R7.3).
4. Owner approval records the booking as **confirmed**; rejection records the rejection and its reason (R7.4). Confirmation **re-validates the slot inside the confirmation transaction**, and the database enforces the invariant directly (amendment #9): an **exclusion constraint per tenant over confirmed bookings' time ranges** makes two overlapping confirmed bookings impossible to commit, even if two approvals race. Intervals are **half-open** — `[starts_at, ends_at)` — so back-to-back bookings may touch end-to-start without counting as an overlap.
5. Today's confirmed bookings and pending requests appear in Denana's morning Briefing (R7.5).

**Retail Pack (Toko Seragam).** Entities: products, variants (item × size) with a stock count per variant, suppliers, and purchase orders with lines. Flows:

- The **stock routine** flags every variant at or below the Playbook's low-stock threshold in a Stock Task (R8.2).
- A **supplier follow-up** is drafted from the Playbook template with item, quantity, and PO reference taken from the records, then passes Checker + Approval Gate; on approval it becomes *sendable* (recorded in-app; no live channel in this slice) (R8.3, R8.4).
- **Stale PO (amendment #21).** A purchase order is **stale** when it is not fully received **7 days after its creation date**; stale POs are surfaced by the stock routine and the Briefing as follow-up candidates. A low-stock follow-up that has **no purchase order must not invent a reference**: the draft either asks the owner to choose the supplier/PO it belongs to, or stops as an anomaly for the owner to resolve — it never fabricates a PO reference to fill the template.
- **Goods receipt (amendment #20).** The quantity entered is a **delta** — the amount received in this receipt event, not a running total. Each receipt is an **immutable record with its own id** (`goods_receipts`, §3), which makes submission idempotent: re-submitting the same receipt changes nothing. Recording a receipt updates stock, accumulates `qty_received` on the PO lines, flags any difference from the ordered quantities as an anomaly for the owner (R8.5), and writes its Audit Log entry — **all in one transaction**. Rules: a **partial** receipt (received so far < ordered) is normal and leaves the PO open; an **over-receipt** (received > ordered) is recorded and flagged as an anomaly, never silently capped; **negative quantities are rejected**. Stock changes always go through this service (or an owner edit), never through direct table writes, so every change is audited with before/after values.

### 2.9 Data export and offboarding

Settles architecture question 2 (founder session, 7 Nov 2026) together with R1.4:

- **Permission matrix (amendment #18).** The **owner** may export their own tenant's data at any time (the Settings export, §2.12). **Verification of an offboarding archive and deactivation are operator-only.** Operator accounts are provisioned by the project operator (seeded/created by operator action, §Technology decisions) — never by self-serve signup.
- **Export contents (amendment #15).** An export produces, for one tenant, a downloadable archive containing one structured file (JSON, with CSV for flat entities) per entity type, explicitly: the Playbook (including its version history), the business profile (tenant record), catalog (treatments, or products), variants and stock counts, suppliers, purchase orders and their lines, bookings, tasks, threads, messages, briefings, settings — **for every pack that holds data for this tenant, not only the active one** — and the tenant's full Audit Log. **Credentials and auth secrets (password hashes, session tokens) are never exported.**
- The export runs inside that tenant's scope only, and the export itself is written to the Audit Log (actor, timestamp, entity counts) (R6.1).
- **Cutoff and verification (amendment #16).** Every export records a **cutoff timestamp** and an **entity-count manifest**; verification checks the archive against that manifest. If any tenant data changes after the cutoff, the archive is stale: a **fresh export and a new verification are required** before deactivation may proceed.
- **Offboarding order is fixed:** export first → operator verifies the archive → tenant deactivated → deletion only as a separate, later, explicit operator action. The slice implements export + deactivation; hard deletion is intentionally not a self-serve button.
- **Deactivation is enforced everywhere (amendment #17).** Tenant status is checked on **every server operation, including requests carrying an already-issued session** — a live session grants nothing once the tenant is deactivated. Deactivation revokes the tenant's active sessions, disables its public intake page, stops its routines and any executor work, and expires all of its pending approvals. Data is retained read-only.

### 2.10 Online/offline (design level only)

Settles architecture question 3 at the level the requirements demand (offline synchronisation is Out of Scope for the build):

- The server (PostgreSQL) is the single source of truth; the PWA is online-first in this slice and caches only its shell for fast loading.
- The designed sync model, for the post-competition offline phase: the client keeps an **outbox** of intended mutations, each carrying a client-generated idempotency key and the tenant scope; on reconnect, the server re-validates tenant scope and Checker rules per mutation before applying it — a queued mutation is a *request*, never a pre-approved fact.
- Conflict policy by data class: stock counts and anything payment-adjacent are **server-wins** (the server value stands; the client entry is flagged as an anomaly for the owner); drafts and notes are last-writer-wins. This mirrors the safety mandate: offline convenience never outranks record integrity.

### 2.11 Briefing routine

- The Routine Engine runs per tenant on the Playbook's schedule (default: early morning, tenant timezone) via the instance scheduler (system cron) (R9.1).
- A Briefing is assembled **from records**: yesterday's task outcomes (done / rejected / expired), today's confirmed bookings (Services Pack), current stock flags (Retail Pack), and — always explicitly — the list of tasks still Pending Approval (R9.2).
- The same routine code serves both packs; pack sections plug in, so the two proof tenants' Briefings differ only through Playbook data (R9.3). The model may phrase the summary via the Gateway, but every fact in the Briefing comes from a query result.
- Briefings are stored and archived; any past Briefing can be reopened from the workspace (R9.4).
- **Briefing contract (amendment #25).** Generation is idempotent per **(tenant, schedule date)**: re-running the routine for the same date never creates a duplicate Briefing. The reporting period ("yesterday", "today") is computed in the **tenant's timezone**. Approval expiry is applied **before** the pending-approvals snapshot is taken, so the Briefing never lists an approval that has already lapsed. A stored Briefing is an **immutable archive**; regenerating produces a new Briefing record rather than mutating the archived one.

### 2.12 Owner workspace (UI structure)

One navigation shell for both applications (R3.4), mobile-first:

- **Board** — the task pipeline. On phone viewports it becomes a per-status stacked view with status filter chips; approve, reject, chat, and briefing actions are all completable from the phone viewport (R3.1, R3.2).
- **Chat** — thread list (Maestro + specialists) and the conversation view.
- **Briefings** — today's Briefing plus the archive.
- **Catalog / Stock or Bookings** — the active pack's screens (owner-editable catalog and stock per R8.1).
- **Settings** — assistant display name, Playbook view, model configuration, data export.

Only Playbook-driven content differs between the two proof applications; the shell, board, and pipeline UI are identical.

---

## Data Models

All business tables carry `tenant_id` (FK to `tenants`) and are covered by RLS policies keyed to it (§2.1). Timestamps are UTC; display uses the tenant's timezone from the Playbook. Cross-entity references use **composite foreign keys `(tenant_id, referenced_id)`** (amendment #4), so a row can only ever reference rows of the same tenant — cross-tenant references are impossible to write, not merely refused on read; RLS write policies carry `WITH CHECK` clauses enforcing the same boundary.

### Core tables

| Table | Key fields | Notes |
|---|---|---|
| `tenants` | id, name, type, active_pack, timezone, status (active/deactivated) | One row per business |
| `profiles` | user_id (FK auth), tenant_id, role (owner/operator) | Binds a login to exactly one tenant in this slice |
| `playbooks` | id, tenant_id, version, config (JSONB), active (bool) | Validated before activation (§2.2) |
| `tasks` | id, tenant_id, title, origin, agent, status (incl. Failed), payload (JSONB draft), payload_revision, anomaly (text, nullable), error (text, nullable), approval_expires_at, created_by, timestamps | The pipeline unit (§2.3); payload is revisioned and approval binds to a revision (§2.5); `error` records the failure on Failed tasks |
| `audit_log` | id, tenant_id, task_id (nullable), actor (owner/agent/system), actor_id (stable identity of the actor), type, payload (JSONB), created_at | **Append-only:** no update/delete path exists in code, and database grants revoke UPDATE, DELETE, and TRUNCATE from every application role; no foreign-key cascade touches this table (R6.2). Tamper-evidence in this slice rests on those grants plus the append-only code path; cryptographic hash-chaining is post-competition hardening and is not claimed here (amendment #6) |
| `threads` | id, tenant_id, kind (maestro/specialist), agent, title | One Maestro + one per specialist (R4.1) |
| `messages` | id, tenant_id, thread_id, sender (owner/agent), body, task_id (nullable), created_at | Commands link to the Task they created (R4.2) |
| `briefings` | id, tenant_id, date, sections (JSONB), created_at | Archived, reopenable (R9.4) |
| `settings` | tenant_id, assistant_name, model_provider, model_id | Rename takes effect immediately (R4.5); gateway config per tenant (R10.2) |

### Services Pack tables

| Table | Key fields | Notes |
|---|---|---|
| `treatments` | id, tenant_id, name, duration_minutes, price | Loaded from the Playbook catalog (R7.1) |
| `bookings` | id, tenant_id, customer_name, treatment_id, starts_at, ends_at, status (requested/confirmed/rejected), reject_reason, task_id | Overlap checked against `confirmed` rows (R7.3) |

### Retail Pack tables

| Table | Key fields | Notes |
|---|---|---|
| `products` | id, tenant_id, name, category | Uniform items |
| `variants` | id, tenant_id, product_id, size_label, sku, stock_qty | Stock lives per variant (R8.1) |
| `suppliers` | id, tenant_id, name, contact | Follow-up recipients come from these records |
| `purchase_orders` | id, tenant_id, supplier_id, status (draft/ordered/received/closed), reference | |
| `po_lines` | id, tenant_id, po_id, variant_id, qty_ordered, qty_received | `qty_received` is the accumulated sum of receipt deltas; variance = received − ordered (R8.5) |
| `goods_receipts` | id, tenant_id, po_id, lines (JSONB: per-line received deltas), created_by, created_at | One immutable record per receipt event; its id makes receipt submission idempotent (§2.8) |

### Relationships (summary)

```mermaid
erDiagram
    tenants ||--o{ playbooks : has
    tenants ||--o{ tasks : owns
    tenants ||--o{ audit_log : owns
    tenants ||--o{ threads : owns
    threads ||--o{ messages : contains
    tasks ||--o{ audit_log : traced_by
    tenants ||--o{ bookings : owns
    bookings }o--|| treatments : books
    tenants ||--o{ products : owns
    products ||--o{ variants : has
    purchase_orders ||--o{ po_lines : contains
    po_lines }o--|| variants : orders
    tenants ||--o{ briefings : receives
```

---

## Correctness Properties

*A property is a characteristic or behaviour that holds true across all valid executions of the system. Each property is testable and maps to the requirements it validates.*

### Property 1: Tenant isolation
For any data read performed for a caller, every returned record's `tenant_id` equals the caller's tenant; any reference to another tenant's record is refused and audited.
**Validates: Requirements 1.1, 1.2, 1.3**

### Property 2: Pipeline discipline
For any agent output, the output becomes actionable only after passing the Checker, and any output whose action is external or money-adjacent becomes executable only from the Pending Approval state after an owner approval.
**Validates: Requirements 5.1, 5.3**

### Property 3: Payment authority
For any change to a payment state, there exists a deterministic rule evaluation and an explicit owner approval event in the Audit Log preceding it; no model output alone ever precedes such a change.
**Validates: Requirements 5.5, C3**

### Property 4: Approval expiry
For any task in Pending Approval whose expiry time has passed, the task's action is cancelled and its status is Expired, whether the expiry is observed by the sweep or by a later read.
**Validates: Requirements 5.4**

### Property 5: Audit completeness and immutability
For any agent action, Checker result, approval decision, or export, an Audit Log entry exists; and for any audit entry, no operation in the system modifies or deletes it.
**Validates: Requirements 6.1, 6.2**

### Property 6: Booking overlap
For any two confirmed bookings of the same tenant, their time intervals do not overlap; a request that would overlap is flagged as an anomaly before it can reach Pending Approval. The invariant is enforced in the database itself — an exclusion constraint on confirmed bookings' half-open time ranges (§2.8) — and re-validated inside the confirmation transaction, so it holds even under concurrent approvals.
**Validates: Requirements 7.3**

### Property 7: Stock arithmetic
For any goods receipt, each variant's stock increases by exactly the received quantity, and any line whose received quantity differs from the ordered quantity produces an anomaly flag.
**Validates: Requirements 8.5**

### Property 8: Playbook activation completeness
For any Playbook missing a field required by its active pack, activation is refused and the refusal names exactly the missing fields; for any complete Playbook, switching it changes the presented application without code changes.
**Validates: Requirements 2.2, 2.3**

### Property 9: Briefing fidelity
For any generated Briefing, every fact it states (bookings, stock flags, pending approvals, task outcomes) is present in the tenant's records for the relevant period, and pending approvals are always listed.
**Validates: Requirements 9.1, 9.2**

### Property 10: Usage accounting and honest failure
For any model call, a `model.usage` audit entry records tenant, task, provider, model, and tokens when reported; for any provider failure, the affected task ends in a visible error state and no result is fabricated.
**Validates: Requirements 10.3, 10.4**

---

## Error Handling

| Situation | Behaviour |
|---|---|
| Cross-tenant record reference | Refuse (not found/forbidden), write `security.cross_tenant_attempt` audit entry (R1.3) |
| Playbook fails validation | Activation refused; exact missing/invalid field list returned; tenant stays inactive (R2.3) |
| Checker finds an inconsistency | Task flagged with the specific anomaly, returned to Working; output not shown as actionable (R5.2) |
| Approval not decided in time | Action cancelled, task marked Expired (cron sweep + lazy check) (R5.4) |
| Model provider unreachable / error | Task fails with a visible error state (Failed); failure audited; no fabricated result (R10.4) |
| Model call times out | Treated as a provider failure: the task ends Failed and the timeout is audited (§2.7) |
| Model returns malformed structured output | Output rejected by schema validation; counts as a failed attempt under the bounded-rework rule — after the bound, the task ends Failed; never rendered as a valid draft (§2.7) |
| Intake submission invalid (missing fields, past time) | Rejected at the form with field-level messages; no Task created |
| Export requested for a tenant | Runs in that tenant's scope only; completion audited with entity counts (§2.9) |

## Testing Strategy

- **Unit tests** for the deterministic Checker rules, the task state machine (legal/illegal transitions), booking-overlap detection, stock arithmetic, and Playbook validation — including property-style tests that generate random record sets for Properties 1, 6, 7, and 8.
- **Integration tests** against a test database seeded with both proof tenants: cross-tenant access attempts are refused and audited (Property 1); the full booking flow (intake → draft → check → approve → confirmed) and the full retail flow (stock flag → follow-up draft → approval → receipt with variance) run end to end.
- **Gateway tests** use the test-only fake adapter; a separate smoke test verifies the real Bedrock adapter answers and that a forced provider failure produces the visible error state (Property 10).
- **End-to-end smoke (Playwright, phone viewport):** fresh seed → owner login → board renders → command via Maestro chat creates a task → approve a booking → briefing shows it. This is the same path the demo video follows.

## Deployment and evaluation readiness

- The Next.js app runs on an AWS Lightsail instance with a Lightsail managed PostgreSQL database; system cron entries drive the Routine Engine and the expiry sweep; runtime cost is drawn from the AWS Activate credit pool.
- The seed script creates both tenants, their owners, Playbooks, catalogs, and a small history of tasks and briefings, so a fresh clone plus the README steps reproduces the full demo (R11.1, R11.2).
- The live URL is part of the submission; evaluator credentials are documented in the Devpost submission only, never in the public repository (R11.3).

## Decisions recorded by this design

1. Open Item 1 (stack) — **settled, then amended by founder decision (19 Nov 2026):** Next.js PWA on AWS Lightsail + PostgreSQL (Lightsail managed database), paid from the owned AWS Activate credit pool (§Architecture table). The first draft named the blueprint default (Vercel + Supabase free tiers, as carried in the requirements' Open Item 1); an owned-resource scan under the founder's workflow rule (5 Nov 2026) showed those free tiers are not resources PahamAI owns, while AWS Activate ($5,100, to Nov 2028) and Cloudflare for Startups ($10,000) are. The founder chose AWS because it preserves PostgreSQL + RLS unchanged; Cloudflare (Workers + D1) is recorded as the alternative. The requirements document itself is unchanged, per Gate 1.
2. Open Item 2 (auth) — **settled:** application-level credentials auth (Auth.js), one owner per tenant in this slice.
3. Open Item 3 (intake presentation) — **settled:** both a public per-tenant intake page and a workspace "simulate request" action, feeding the identical pipeline (§2.8).
4. Open Item 4 (build account) — **decided by the founder (19 Nov 2026):** the competition build runs under the founder's personal Kiro account (Google sign-in, same business email), which holds the 4,000 Kiroween credits expiring 31 Dec 2026 — the expiring credits are burned first, and every build session stays under that one sign-in so the `/.kiro` trail stays consistent. The Pro+ subscription (AWS IAM Identity Center sign-in, 2,000 credits/month) is reserved as the post-competition development lane; its activation is not on the build critical path.
5. The deferred architecture session (7 Nov 2026) is settled at design level: tenant separation (§2.1, §3), export and offboarding order (§2.9), offline model (§2.10, design only).
6. The WhatsApp Follow-up Agent as an optional MCP connector is **not** part of this design or the requirements; it enters scope only on the founder's explicit instruction, as a requirements change first.
7. Framework and mobile path (founder, 19 Nov 2026): Next.js is confirmed for this slice; client separation is a binding architectural rule, and the mobile path (PWA → Capacitor wrapper → React Native client only if proven necessary) is recorded under Architecture. Expo / React Native and Flutter were weighed and set aside for this slice.
8. Spec review amendments (19 Nov 2026) — **design v1.4:** the locked spec was red-teamed by GPT-6.1 Sol (the selected main-brain candidate) before S1; the founder passed Elsa's evaluation of that review, and its accepted findings are applied as amendments #1–22, #25, and #29 across §2.1–§2.11, §3, §4, and the Technology decisions (Failed status, DAL transaction contract, database role contract, composite tenant foreign keys, atomic audit, revision-bound approval, database-enforced booking overlap, intake and receipt contracts, export/offboarding enforcement, Briefing contract, and the Auth.js minimum contract). No locked decision (stack, framework, build account, repo name, C3, scope) is changed; `requirements.md` is unchanged. Tasks-side findings (#24, #26–28, #30) land in `tasks.md` v1.1.
9. Maestro answers business-data questions (founder, 5 Dec 2026) — **design v1.5, amendment #9 (§2.6):** intent-based routing in all threads, new deterministic pack-registered intents, no task for answered questions, clarification fallback in the Maestro thread. Supersedes only the thread-restricted routing rule of tasks 8.3/9.4. No locked decision (stack, C3, scope) is changed; `requirements.md` is unchanged.
10. Question translator layer (founder, 7 Dec 2026) — **design v1.6, amendment #31 (§2.6):** a missed business-data question in the Maestro thread is translated into a registered intent by one validated model call (no tenant data in the prompt, no tools, no task), with a new `services.bookings_range` intent and the founder decisions week = Monday to Sunday, 90% acceptance threshold, Maestro thread only. `requirements.md` is unchanged.
11. Tenant born from chat (founder, 8 Dec 2026) — **design v1.7, amendment #32 (§2.6):** an account without a tenant enters one pre-tenant setup thread (self-serve); a deterministic question-and-answer machine, with no model, builds a Playbook draft from the pack's setup fragment; the draft is validated by the existing Playbook validator and a tenant is born only on explicit owner approval, through the existing activation path. v1 limit: one account, one tenant. `requirements.md` is unchanged.
