-- Tenant slug and the public intake slug lookup (task 13.2). Design §2.1 (slug lookup), §2.8 / amendment #19,
-- founder decision D (1 Dec 2026): the slug is a tenant column; Denana's seeded slug is "denana".
--
-- 1. tenants.slug: optional (only tenants with a public page have one), lowercase letters, digits and single
--    hyphens, 1-63 characters, unique across tenants. The seed loader sets it (Denana: "denana").
-- 2. aruna_intake_lookup(slug): the second narrow bootstrap lookup of design §2.1. The unauthenticated intake
--    has no tenant context yet, so it cannot read tenants through RLS. This security-definer function returns
--    ONLY the tenant id, the business name, the active pack and the status for ONE exact slug, and nothing
--    else. It is granted to the app role alone (not the service role, not public).
alter table tenants add column slug text;
alter table tenants add constraint tenants_slug_format check (slug is null or slug ~ '^[a-z0-9]+(-[a-z0-9]+)*$' and length(slug) <= 63);
create unique index tenants_slug_key on tenants (slug) where slug is not null;
create function aruna_intake_lookup(p_slug text)
  returns table (tenant_id uuid, business_name text, active_pack text, status text)
  language sql stable security definer
  set search_path = pg_catalog, public
  as $$ select t.id, t.name, t.active_pack, t.status from public.tenants t where t.slug = p_slug and p_slug is not null $$;
do $$
declare
  app_role text := current_setting('aruna.app_role');
begin
  execute 'revoke all on function aruna_intake_lookup(text) from public';
  execute format('grant execute on function aruna_intake_lookup(text) to %I', app_role);
end $$;
