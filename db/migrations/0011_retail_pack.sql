-- Retail Pack entities (task 12.1). Design §3 (Retail Pack tables, amendments #4, #20), R8.1, R8.5.
--
-- Tables: products, variants, suppliers, purchase_orders, po_lines, goods_receipts.
-- Every table carries tenant_id with the same forced RLS policy as the core tables, and every
-- cross-entity reference is a composite foreign key (tenant_id, referenced_id), so a row can only
-- reference rows of its own tenant (amendment #4).
--
-- Founder decisions recorded for this task:
--  * Colour is a nullable `colour` column on variants (no separate table).
--  * Prices stay in the Playbook catalog. There is no price column anywhere in this migration.
--  * goods_receipts is created here (it is also used by task 12.5).
--  * The stale-purchase-order rule (7 days) is NOT implemented here. purchase_orders only stores
--    created_at; the rule belongs to the stock routine (12.3) and is proven in 12.6.
--
-- Stock lives in variants.stock_qty. This migration does not stop other code writing it; the
-- stock service of 12.2 is the single writer that audits before/after values (design §2.8).

create table products (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants (id) on delete restrict,
  name       text not null check (length(btrim(name)) > 0),
  category   text check (category is null or length(btrim(category)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id)
);
create index products_tenant_name_idx on products (tenant_id, name);
select aruna_enable_tenant_rls('products');

create table variants (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants (id) on delete restrict,
  product_id uuid not null,
  size_label text not null check (length(btrim(size_label)) > 0),
  colour     text check (colour is null or length(btrim(colour)) > 0),
  sku        text not null check (length(btrim(sku)) > 0),
  stock_qty  integer not null default 0 check (stock_qty >= 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, sku),
  foreign key (tenant_id, product_id) references products (tenant_id, id) on delete restrict
);
create index variants_tenant_product_idx on variants (tenant_id, product_id);
select aruna_enable_tenant_rls('variants');

create table suppliers (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants (id) on delete restrict,
  name       text not null check (length(btrim(name)) > 0),
  contact    text check (contact is null or length(btrim(contact)) > 0),
  created_at timestamptz not null default now(),
  updated_at timestamptz not null default now(),
  unique (tenant_id, id)
);
select aruna_enable_tenant_rls('suppliers');

create table purchase_orders (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete restrict,
  supplier_id uuid not null,
  status      text not null default 'draft' check (status in ('draft', 'ordered', 'received', 'closed')),
  reference   text not null check (length(btrim(reference)) > 0),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, reference),
  foreign key (tenant_id, supplier_id) references suppliers (tenant_id, id) on delete restrict
);
create index purchase_orders_tenant_status_idx on purchase_orders (tenant_id, status, created_at);
select aruna_enable_tenant_rls('purchase_orders');

-- qty_received is the accumulated sum of receipt deltas (design §3). It has no upper bound: an
-- over-receipt is recorded and flagged, never capped (design §2.8).
create table po_lines (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete restrict,
  po_id       uuid not null,
  variant_id  uuid not null,
  qty_ordered integer not null check (qty_ordered > 0),
  qty_received integer not null default 0 check (qty_received >= 0),
  created_at  timestamptz not null default now(),
  updated_at  timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, po_id, variant_id),
  foreign key (tenant_id, po_id) references purchase_orders (tenant_id, id) on delete restrict,
  foreign key (tenant_id, variant_id) references variants (tenant_id, id) on delete restrict
);
create index po_lines_tenant_variant_idx on po_lines (tenant_id, variant_id);
select aruna_enable_tenant_rls('po_lines');

-- One immutable row per receipt event. Its id is the idempotency key for task 12.5, so it has a
-- default but a caller may supply it. `lines` holds the per-line received deltas, e.g.
-- [{"po_line_id": "...", "qty": 3}]. Its shape is validated by the receipt service in 12.5.
create table goods_receipts (
  id         uuid primary key default gen_random_uuid(),
  tenant_id  uuid not null references tenants (id) on delete restrict,
  po_id      uuid not null,
  lines      jsonb not null check (jsonb_typeof(lines) = 'array' and jsonb_array_length(lines) > 0),
  created_by text not null check (length(btrim(created_by)) > 0),  -- stable actor id, as in audit_log.actor_id
  created_at timestamptz not null default now(),
  unique (tenant_id, id),
  foreign key (tenant_id, po_id) references purchase_orders (tenant_id, id) on delete restrict
);
create index goods_receipts_tenant_po_idx on goods_receipts (tenant_id, po_id, created_at);
select aruna_enable_tenant_rls('goods_receipts');

-- Deactivated tenants are read-only (task 10.4).
select aruna_enable_deactivation_guard('products');
select aruna_enable_deactivation_guard('variants');
select aruna_enable_deactivation_guard('suppliers');
select aruna_enable_deactivation_guard('purchase_orders');
select aruna_enable_deactivation_guard('po_lines');
select aruna_enable_deactivation_guard('goods_receipts');

-- Grants: no DELETE for any runtime role. goods_receipts is immutable: SELECT and INSERT only.
do $$
declare
  app_role text := current_setting('aruna.app_role');
  svc_role text := current_setting('aruna.service_role');
  t text;
begin
  foreach t in array array['products', 'variants', 'suppliers', 'purchase_orders', 'po_lines'] loop
    execute format('revoke all on %I from public', t);
    execute format('grant select, insert, update on %I to %I, %I', t, app_role, svc_role);
  end loop;
  execute 'revoke all on goods_receipts from public';
  execute format('grant select, insert on goods_receipts to %I, %I', app_role, svc_role);
end $$;
