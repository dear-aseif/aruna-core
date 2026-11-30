-- Supplier follow-ups marked sendable (task 12.4). Design §2.8, R8.3, R8.4.
--
-- One immutable row per approved follow-up draft: the owner's approval event (and nothing else)
-- inserts it, inside the approval transaction. "Sendable" is an in-app record only: no live
-- channel exists in this build, nothing is sent. A rejected or expired draft leaves no row.
--
-- Every reference is a composite foreign key (tenant_id, id), so a row can only point at rows of
-- its own tenant (amendment #4). One row per task: approving twice cannot create a second one.
create table sendable_followups (
  id          uuid primary key default gen_random_uuid(),
  tenant_id   uuid not null references tenants (id) on delete restrict,
  task_id     uuid not null,
  po_id       uuid not null,
  po_line_id  uuid not null,
  supplier_id uuid not null,
  variant_id  uuid not null,
  revision    integer not null check (revision >= 1),   -- the checked task revision that was approved
  message     text not null check (length(btrim(message)) > 0),
  fields      jsonb not null check (jsonb_typeof(fields) = 'object'),
  approved_by text not null check (length(btrim(approved_by)) > 0),  -- stable actor id, as in audit_log.actor_id
  created_at  timestamptz not null default now(),
  unique (tenant_id, id),
  unique (tenant_id, task_id),
  foreign key (tenant_id, task_id) references tasks (tenant_id, id) on delete restrict,
  foreign key (tenant_id, po_id) references purchase_orders (tenant_id, id) on delete restrict,
  foreign key (tenant_id, po_line_id) references po_lines (tenant_id, id) on delete restrict,
  foreign key (tenant_id, supplier_id) references suppliers (tenant_id, id) on delete restrict,
  foreign key (tenant_id, variant_id) references variants (tenant_id, id) on delete restrict
);
create index sendable_followups_tenant_po_idx on sendable_followups (tenant_id, po_id, created_at);
select aruna_enable_tenant_rls('sendable_followups');
select aruna_enable_deactivation_guard('sendable_followups');
-- Immutable: SELECT and INSERT only, no DELETE, for every runtime role.
do $$
declare
  app_role text := current_setting('aruna.app_role');
  svc_role text := current_setting('aruna.service_role');
begin
  execute 'revoke all on sendable_followups from public';
  execute format('grant select, insert on sendable_followups to %I, %I', app_role, svc_role);
end $$;
