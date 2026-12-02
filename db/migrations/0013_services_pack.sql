-- Services Pack entities (task 13.1). Design §3 (Services Pack tables), §2.8 / amendment #9, amendment #4, R7.1, R7.3.
--
-- Tables: treatments, bookings. Both carry tenant_id with the same forced RLS policy as every business
-- table, and every cross-entity reference is a composite foreign key (tenant_id, referenced_id).
--
-- Booking status vocabulary (binding): 'requested', 'confirmed', 'rejected'.
--  * Only 'confirmed' rows ever count for overlap. 'requested' is pending intent and never blocks a slot;
--    'rejected' is history and never blocks.
--  * Flow (founder decision A): a bookings row is created only inside the approval transaction (13.4):
--    approve -> 'confirmed', reject -> 'rejected' with reject_reason. The flow never writes 'requested'.
--
-- The overlap invariant lives in the database (amendment #9): an exclusion constraint per tenant over
-- confirmed bookings' half-open ranges [starts_at, ends_at). Back-to-back bookings (one ends exactly when
-- the next starts) do not overlap. btree_gist is installed by migration 0001.
--
-- Prices stay in the Playbook catalog's authority until activation, then the database is authoritative
-- (task 2.4 ruling), so treatments stores price (design §3).
create table treatments (
  id               uuid primary key default gen_random_uuid(),
  tenant_id        uuid not null references tenants (id) on delete restrict,
  name             text not null check (length(btrim(name)) > 0),
  duration_minutes integer not null check (duration_minutes > 0),
  price            integer not null check (price >= 0),  -- whole currency units
  created_at       timestamptz not null default now(),
  updated_at       timestamptz not null default now(),
  unique (tenant_id, id)
);
-- Identity of a treatment inside a tenant is its name, case-insensitively (as the Playbook fragment enforces).
create unique index treatments_tenant_name_key on treatments (tenant_id, lower(name));
select aruna_enable_tenant_rls('treatments');
create table bookings (
  id            uuid primary key default gen_random_uuid(),
  tenant_id     uuid not null references tenants (id) on delete restrict,
  customer_name text not null check (length(btrim(customer_name)) > 0),
  treatment_id  uuid not null,
  starts_at     timestamptz not null,
  ends_at       timestamptz not null,
  status        text not null default 'requested' check (status in ('requested', 'confirmed', 'rejected')),
  reject_reason text check (reject_reason is null or length(btrim(reject_reason)) > 0),
  task_id       uuid,
  created_at    timestamptz not null default now(),
  updated_at    timestamptz not null default now(),
  unique (tenant_id, id),
  check (ends_at > starts_at),
  -- A rejection always carries its reason; no other status does.
  check ((status = 'rejected') = (reject_reason is not null)),
  foreign key (tenant_id, treatment_id) references treatments (tenant_id, id) on delete restrict,
  foreign key (tenant_id, task_id) references tasks (tenant_id, id) on delete restrict,
  -- Denana serves one client at a time: no two confirmed bookings of a tenant may overlap.
  constraint bookings_no_confirmed_overlap
    exclude using gist (tenant_id with =, tstzrange(starts_at, ends_at, '[)') with &&) where (status = 'confirmed')
);
-- One booking per originating task (the approval transaction is idempotent per task).
create unique index bookings_tenant_task_key on bookings (tenant_id, task_id) where task_id is not null;
create index bookings_tenant_status_start_idx on bookings (tenant_id, status, starts_at);
select aruna_enable_tenant_rls('bookings');
-- Deactivated tenants are read-only (task 10.4).
select aruna_enable_deactivation_guard('treatments');
select aruna_enable_deactivation_guard('bookings');
-- Grants: no DELETE for any runtime role.
do $$
declare
  app_role text := current_setting('aruna.app_role');
  svc_role text := current_setting('aruna.service_role');
  t text;
begin
  foreach t in array array['treatments', 'bookings'] loop
    execute format('revoke all on %I from public', t);
    execute format('grant select, insert, update on %I to %I, %I', t, app_role, svc_role);
  end loop;
end $$;
