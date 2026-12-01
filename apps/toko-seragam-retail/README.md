# Application 2: Toko Seragam (Retail)

## What it is

A back-office assistant for a school-uniform shop: product variants (size and
type), stock with low-stock flagging, purchase orders, goods receipt, and
supplier follow-up drafts. The owner approves every outgoing draft; nothing is
sent on a live channel in this build.

## Tenant

Toko Seragam, a synthetic tenant seeded from
`apps/toko-seragam-retail/playbook.json` (pack: `retail`).

## Core modules it builds on

- Tenancy and Data Access Layer: every pack table carries `tenant_id` with RLS.
- Task pipeline: stock flags and follow-ups run Queued to Done with audit entries.
- Checker and Approval Gate: follow-up drafts are checked, then approved by the
  owner against the exact checked revision.
- Model Gateway: drafts are phrased through the gateway; facts come from records.
- Briefings: the pack adds a current-stock-flags section.
- Export: the pack registers its entities for the owner data export.

## What is in this folder

- `playbook.json`: the shop's Playbook (catalog with size, colour and price per
  variant, low-stock threshold, follow-up template). Colour is required per variant.
  Prices stay here; there is no price column in the database.
- `src/pack.ts`: the pack registration: the Playbook schema fragment, the screens,
  and the export entities. `src/server/packs/index.ts` registers it.
- `src/catalog-loader.ts`: loads the Playbook catalog into `products` and `variants`.
  Identity is (tenant, SKU); a re-run inserts nothing and never overwrites owner
  edits. `npm run db:seed` runs it for the seeded shop.
- `tests/`: the pack's tests (`npm test` runs them with the core tests).
- Database tables, in `db/migrations/0011_retail_pack.sql`: `products`, `variants`
  (size, `colour`, `sku`, `stock_qty`), `suppliers`, `purchase_orders`, `po_lines`,
  and `goods_receipts` (immutable receipt events, used from task 12.5). All are
  tenant-scoped with row-level security and composite tenant foreign keys.

## Status

Task 12.1 (pack registration, entities, migration, application folder) and task 12.2
(Catalog and Stock screens, stock service, `inventory.json` initial stock applied
through the stock service by `npm run db:seed`) are done in code. The stock routine (12.3) and the supplier
follow-up flow (12.4) and goods receipt (12.5) are done in code. Task 12.6 adds the Retail
briefing section `retail.stock_flags` (`src/briefing-section.ts`: variants at or below the
Playbook threshold and stale purchase orders, read from records and rendered from the EN/ID
strings table; registered for Retail tenants only from `src/server/packs/index.ts`) and the pack
tests in `tests/stock-briefing.test.ts`.
## Supplier follow-up (task 12.4)
- The owner asks in chat (the Maestro thread routes stock and follow-up wording to the Stock specialist, or write in the Stock thread).
- `src/followup.ts` prepares the draft in code: the Playbook template is filled with the supplier, PO reference,
  item and quantity read from the flagged variant's purchase order line. No model writes a fact.
- Only a purchase order with status `ordered` counts (placed, awaiting delivery; the other statuses are `draft`,
  `received` and `closed`). A draft or closed PO is never flagged stale and never used as a follow-up source, even
  when it is old and partly received. The approval-time re-check uses the same rule.
- No ordered purchase order or supplier on record: no draft, no invented reference. The task stays Working with an anomaly
  asking the owner which supplier / PO is meant (or to add the PO).
- Checker rules (pack `retail`): required fields, supplier / PO reference / item equal the records, quantity equals the PO line's
  `qty_ordered`, message equals the template filled with the draft's own fields. No Retail action here touches payment state.
- Approval marks the draft sendable: one immutable `sendable_followups` row (migration 0012) written inside the approval
  transaction. Recorded in-app only; nothing is sent.

## Demo on the live core

- URL: https://aruna.pahamai.com
- Seeded owner account: `owner@toko-seragam.example`
- The password is held by the founder and given to evaluators through the
  submission form only. It is not stored in this repository.

The core (sign-in, board, chat, briefings, EN/ID) is live now. Retail screens
appear once group 12 is built.
