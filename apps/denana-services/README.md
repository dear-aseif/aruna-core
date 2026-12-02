# Application 1: Denana (Services)

## What it is

A booking assistant for a women-only facial treatment studio in Bima:
treatments with duration and price, bookings with overlap protection, and a
public intake page where clients request a slot. The owner approves each
booking confirmation.

## Tenant

Denana, a synthetic tenant seeded from `apps/denana-services/playbook.json`
(pack: `services`).

## Core modules it builds on

- Tenancy and Data Access Layer: every pack table carries `tenant_id` with RLS.
- Task pipeline: each booking request is a task from Queued to Done/Rejected.
- Checker and Approval Gate: the deterministic overlap rule runs before
  Pending Approval; approval binds to the checked revision.
- Model Gateway: confirmation drafts are phrased through the gateway; facts
  come from records.
- Briefings: the pack adds today's confirmed bookings and pending requests.
- Export: the pack registers its entities for the owner data export.

## What is in this folder
- `playbook.json`: the studio's Playbook (treatment catalog with duration and price,
  hours, booking confirmation template). It is the only Denana Playbook file. After
  activation the database is authoritative for the catalog.
- `src/pack.ts`: the pack registration: the Playbook schema fragment, the one screen
  (Bookings; treatments are Playbook configuration, not a screen), and the export
  entities. `src/server/packs/index.ts` registers it.
- `src/treatments-loader.ts`: loads the Playbook catalog into `treatments`. It inserts
  only what is missing (identity is the treatment name, case-insensitive); a re-run
  inserts nothing, never overwrites an owner edit, and writes no audit entry.
  `npm run db:seed` runs it for the seeded studio.
- `src/booking-agent.ts`: registers the Booking specialist's identity. Its executor
  arrives in task 13.3.
- `tests/`: the pack's tests (`npm test` runs them with the core tests).
- Database tables, in `db/migrations/0013_services_pack.sql`: `treatments` and
  `bookings` (status `requested`, `confirmed` or `rejected`). Both are tenant-scoped
  with row-level security and composite tenant foreign keys. An exclusion constraint
  makes two overlapping `confirmed` bookings of one tenant impossible to commit
  (half-open ranges, so back-to-back bookings are fine). Only `confirmed` rows count;
  `requested` and `rejected` rows never block a slot.
- Booking lifecycle: a `bookings` row is created only inside the approval transaction
  (task 13.4): approve gives `confirmed`, reject gives `rejected` with its reason.
  No row exists while a request is pending.
## Status
Task 13.1 (pack registration, entities, migration, treatments loader, Booking
identity, application folder) is done in code. The intake page and "simulate
request" action (13.2), the confirmation draft and overlap rule (13.3), approval
outcomes (13.4), the briefing section (13.5) and the pack tests (13.6) follow in
group 13 of `.kiro/specs/aruna-core/tasks.md`.
## Demo on the live core

- URL: https://aruna.pahamai.com
- Seeded owner account: `owner@denana.example`
- The password is held by the founder and given to evaluators through the
  submission form only. It is not stored in this repository.

The core (sign-in, board, chat, briefings, EN/ID) is live now. The Services Bookings screen
appears once group 13 builds it.
