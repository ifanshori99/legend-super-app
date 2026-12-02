-- General Manager may propose WFC settings (card legend-zmtrl.15, review K).
-- The crossed rule (GM proposes, Owner approves, and back) needs the GM to hold
-- wfc.policy.manage. Template roles are copied into a tenant once
-- (seedTenantRoleTemplates, onConflictDoNothing) and never refreshed, so add the
-- code to the general_manager template rows that already exist. Same grant as
-- packages/shared/src/access/roles.ts; every other template and custom roles
-- receive nothing. `roles` has FORCE RLS, so each tenant is named before its
-- rows are touched. Idempotent: a code the row already holds is not added
-- twice. Pattern: 0523_period_close_override_grants.sql.
DO $$
DECLARE
  target uuid;
  previous_tenant text;
BEGIN
  previous_tenant := current_setting('app.tenant_id', true);
  FOR target IN SELECT id FROM public.tenants LOOP
    PERFORM set_config('app.tenant_id', target::text, true);
    UPDATE public.roles
    SET permissions = permissions || to_jsonb('wfc.policy.manage'::text),
        updated_at = now()
    WHERE tenant_id = target
      AND is_template
      AND template_key = 'general_manager'
      AND NOT (permissions ? 'wfc.policy.manage');
  END LOOP;
  PERFORM set_config('app.tenant_id', coalesce(previous_tenant, ''), true);
END $$;
