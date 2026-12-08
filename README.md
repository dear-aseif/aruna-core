# Aruna Core

A multi-tenant AI agent skeleton for small businesses: one shared core — tenancy, a
task pipeline with human approval, a two-layer checker, an append-only audit log, and
a provider-agnostic model gateway — proven by two working vertical packs.

Built as a **Kiroween 2026** entry (Skeleton Crew). Specification first: the full
spec lives in [`/.kiro/specs/aruna-core/`](.kiro/specs/aruna-core/) and is the
source of truth for everything this codebase does.

## Live demo

https://aruna.pahamai.com

## Map: one core, two applications

| Part | Where | What |
|---|---|---|
| Core | [`src/`](src/), [`db/`](db/) | Tenancy, task pipeline, Checker + Approval, audit log, Model Gateway, briefings, export |
| App 1: Denana (Services) | [`apps/denana-services/`](apps/denana-services/) | Women-only facial studio in Bima: treatments, bookings, public intake page |
| App 2: Toko Seragam (Retail) | [`apps/toko-seragam-retail/`](apps/toko-seragam-retail/) | School-uniform shop: variants, stock, purchase orders, goods receipt |

Both applications run on the same core as two concurrent tenants. Each folder
README says how to demo it.

## Runbook: reproduce the demo from a fresh clone

No credential of any kind is stored in this repository. Every value below is a
variable **name**; you supply the values.

### Prerequisites

- Node.js 24 and npm.
- A PostgreSQL database reachable over TLS, with a migration-owner login. The
  reference demo uses the AWS Lightsail managed database. The committed AWS RDS CA
  bundle in `db/certs` verifies its TLS; set `DATABASE_CA_CERT_FILE` only to use a
  different bundle. The migrator role must be able to create roles (`db:bootstrap-roles`).
- For real model output: an AWS account with Amazon Bedrock access to the model you
  name in `BEDROCK_MODEL_ID`. Without it, chat commands that need the model fail
  visibly on the task; the rest of the app works.

### 1. Clone and install

```bash
git clone https://github.com/dear-aseif/aruna-core.git
cd aruna-core
npm ci
```

### 2. Environment file

Copy the names file and fill in your own values. `.env.local` is gitignored.

```bash
cp .env.example .env.local
```

Names (see `.env.example`): `DATABASE_URL_MIGRATOR`, `DATABASE_URL_APP`,
`DATABASE_URL_SERVICE`, `AUTH_SECRET`, `AUTH_URL`, `NEXT_PUBLIC_APP_URL`,
`BEDROCK_REGION`, `BEDROCK_MODEL_ID`, `BEDROCK_FALLBACK_MODEL_ID` (optional),
`CRON_SECRET`. For local runs set `AUTH_URL`
and `NEXT_PUBLIC_APP_URL` to `http://localhost:3000`. Bedrock credentials come from
the AWS default credential chain: on a laptop export the server-side
`AWS_ACCESS_KEY_ID` and `AWS_SECRET_ACCESS_KEY` in the shell that runs the app (they
are not read from `.env.local`). Generate `AUTH_SECRET` and `CRON_SECRET` as long
random values, for example `openssl rand -base64 48`.

### 3. Database

```bash
npm run db:bootstrap-roles   # creates the app and service roles named in DATABASE_URL_APP / _SERVICE
npm run db:migrate           # applies db/migrations as the migration owner
npm run db:check             # verifies roles, RLS and grants
npm run db:seed              # both tenants, catalogs, 14 days of history
```

`db:bootstrap-roles` is also safe to re-run: roles that already exist get the
password from your env file, so use the same values the running app uses.
`db:seed` is idempotent. It prints the two owner passwords **once**, only when it
creates an owner; they are written nowhere. Keep that output. On a database whose
owners already exist it prints no password; `npm run db:seed -- --reset-passwords`
issues new ones (this invalidates the old ones, so do not run it on a shared database).

### 4. Run locally

```bash
npm run dev      # http://localhost:3000
```

For a production-style run use `npm run build` then `npm start`. Cron endpoints
(expiry sweep, routines) are not public; locally run `npm run tasks:sweep` and
`npm run routines:run` by hand if you want them.

### 5. Seeded owners

| Application | Owner email | Signs in at |
|---|---|---|
| Denana (Services) | `owner@denana.example` | `/sign-in` |
| Toko Seragam (Retail) | `owner@toko-seragam.example` | `/sign-in` |

The passwords are the ones printed by the seed. For the live demo at
https://aruna.pahamai.com they are held by the founder and given to evaluators
through the submission form only.

### 5b. Provision an approved applicant (operator)
For an applicant who has already been approved, the operator creates a tenant-less owner account. There is no self-serve signup.
```bash
npm run operator:provision-owner -- --email applicant@example.com
```
It runs with the service role, generates a password, stores only its argon2id hash, and prints the email and password **once** to the console. Nothing is written to a file or a log, so hand the credentials to the applicant straight away. A second run with the same email is refused and changes nothing. The applicant signs in, is taken to `/setup`, and the tenant is born from the chat flow. At activation the session is revoked, so the applicant must sign in again with the same email and password.
### 6. Demo script

Sign in as each owner on a phone-sized viewport (EN or ID toggle in the header).

**Denana (App 1):**
1. Chat, Maestro thread: ask for a booking, for example "Book a facial for Rina tomorrow at 10:00". A task appears on the Board.
2. Bookings screen (nav, `/p/bookings`): use "simulate request", or open the public intake page `/intake/denana` in a signed-out window and submit a request. Both create the identical task.
3. Board: open the booking task. The Checker result shows; an overlap with a confirmed booking is flagged as an anomaly. Approve it, and the booking appears as confirmed on Bookings. Reject another with a reason.
4. Briefings: today's briefing lists confirmed bookings and pending requests.

**Toko Seragam (App 2):**
1. Catalog and Stock screens (`/p/catalog`, `/p/stock`): variants with low-stock flags; edit a stock quantity as the owner.
2. Chat: ask for a supplier follow-up on a low-stock item. A follow-up draft task is created; approve it on the Board.
3. Stock: record a goods receipt against a purchase order; a variance against the ordered quantity is shown.
4. Briefings: the current stock flags section.

**Either owner:** Settings (rename the assistant, read-only Playbook and model configuration, data export zip) and the task detail page with its audit trail.

### 7. Tests

```bash
npm run typecheck
npm test            # unit and integration tests; the integration tests need the database
npm run test:e2e    # phone-viewport smoke (Playwright; starts its own server on port 3100)
```

Stop `npm run dev` before `npm run test:e2e`. Next.js allows one dev server per
checkout, so Playwright cannot start its server while yours is running.

The integration tests write to the database in `.env.local`. Point them at a
disposable database, not at one holding a live demo.

## Non-negotiable rules baked into the core

- Every business record carries a `tenant_id`; the Data Access Layer is the only
  data path, and PostgreSQL Row-Level Security enforces isolation structurally.
- No payment state ever changes on a model's say-so — deterministic rules plus an
  explicit owner approval event only.
- Every agent action passes a deterministic-first Checker and, for external or
  money-adjacent actions, a human Approval Gate bound to the exact checked revision.
- The audit log is append-only and written in the same transaction as the change
  it records.

## Stack

Next.js (App Router, TypeScript) · PostgreSQL on AWS Lightsail (managed, RLS) ·
Auth.js credentials auth with database sessions · Amazon Bedrock behind a
provider-agnostic Model Gateway · hosted on AWS Lightsail.

## Status

Spec: requirements v1 · design v1.4 · tasks v1.2. The core is deployed live
(24 Nov 2026). The application packs land in group 12 (Retail) and group 13
(Services); the Retail application folder has its Playbook, pack registration and database
migration (task 12.1); the Services folder is still a scaffold.

## Licence

[MIT](LICENSE)
