-- Tenant born from chat (task 18.2, design amendment #32 S1, S5, S6, S8, S9).
--
-- An owner account can now exist BEFORE its tenant. Three changes, none of which alters what an
-- existing tenant can see or do:
--
-- 1. profiles.tenant_id and sessions.tenant_id become nullable. A NULL tenant never satisfies the
--    tenant-isolation policy (tenant_id = app_tenant_id()), so a tenant-less profile or session is
--    invisible to every tenant session and a tenant-less account can read no tenant's data.
--    Only owners may exist without a tenant. The session now also has a plain foreign key on its
--    profile (the composite one is not enforced when tenant_id is NULL).
-- 2. A second, narrow binding: app.account_id (transaction-local, set only by the Data Access Layer's
--    account session). It reaches exactly the caller's own profile row, own tenant-less sessions and
--    own setup draft, nothing else. Claiming a profile for a tenant requires BOTH bindings to agree
--    (the new tenant and the account), so a tenant cannot be attached to another account.
-- 3. setup_drafts: the server-side state and answers of the setup conversation (resumable across
--    sessions). It is keyed by account, holds no business record, and is not tenant data (its
--    born_tenant_id is a plain column, not a tenant_id column, and is not a foreign key so that no
--    cascade or restriction couples it to the tenant lifecycle).
create function app_account_id() returns uuid
  language sql stable
  as $$ select nullif(current_setting('app.account_id', true), '')::uuid $$;

alter table profiles alter column tenant_id drop not null;
alter table profiles add constraint profiles_tenantless_owner_only check (tenant_id is not null or role = 'owner');

alter table sessions alter column tenant_id drop not null;
alter table sessions add constraint sessions_user_fk foreign key (user_id) references profiles (user_id) on delete restrict;

create table setup_drafts (
  account_id      uuid primary key,
  email           text not null check (email = lower(btrim(email)) and length(email) > 0),
  state           jsonb not null,
  -- Reserved at the explicit approval; the tenant row is created under this id.
  born_tenant_id  uuid,
  -- Set when the birth completed (tenant active, account linked).
  born_at         timestamptz,
  created_at      timestamptz not null default now(),
  updated_at      timestamptz not null default now(),
  check ((born_at is null) or (born_tenant_id is not null))
);
alter table setup_drafts enable row level security;
alter table setup_drafts force row level security;

do $$
declare
  app_role text := current_setting('aruna.app_role');
  svc_role text := current_setting('aruna.service_role');
begin
  execute format('grant execute on function app_account_id() to %I, %I', app_role, svc_role);

  execute format(
    'create policy setup_drafts_account on setup_drafts for all to %I, %I using (account_id = app_account_id()) with check (account_id = app_account_id())',
    app_role, svc_role);
  execute 'revoke all on setup_drafts from public';
  execute format('grant select, insert, update on setup_drafts to %I, %I', app_role, svc_role);

  -- A profile is readable by its own account whatever its tenant (so the account can find its tenant).
  execute format('create policy profiles_account_self_select on profiles for select to %I, %I using (user_id = app_account_id())', app_role, svc_role);
  -- Provisioning an account without a tenant is an operator action (no self-serve signup): service role only.
  execute format(
    'create policy profiles_account_provision on profiles for insert to %I with check (tenant_id is null and user_id = app_account_id())',
    svc_role);
  -- Claim: the service role may attach a tenant-less profile to the tenant that is bound in the same
  -- transaction, and only for the bound account. Nothing else about a profile changes through this policy.
  execute format(
    'create policy profiles_account_claim on profiles for update to %I using (tenant_id is null and user_id = app_account_id()) with check (user_id = app_account_id() and tenant_id = app_tenant_id())',
    svc_role);

  -- Tenant-less sessions belong to their account.
  execute format(
    'create policy sessions_account on sessions for all to %I, %I using (tenant_id is null and user_id = app_account_id()) with check (tenant_id is null and user_id = app_account_id())',
    app_role, svc_role);
end $$;
