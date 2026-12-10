-- Only authenticated route handlers enable this transaction-local context.
CREATE FUNCTION app.presence_route(t uuid, scopes text[]) RETURNS boolean
LANGUAGE sql STABLE SET search_path = pg_catalog AS $$
  SELECT t = 'a7c22ce4-dcee-442c-b809-7eb9b14a5d53'::uuid
    AND t::text = current_setting('fv.tenant', true)
    AND current_setting('fv.presence_route', true) = ANY(scopes)
$$;
REVOKE ALL ON FUNCTION app.presence_route(uuid, text[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.presence_route(uuid, text[]) TO fv_founder_village_app_api;

ALTER TABLE app.presence_admission_stripe_events
  ADD COLUMN stripe_subscription_id text,
  ADD COLUMN stripe_created_at timestamptz,
  ADD COLUMN subscription_deleted boolean NOT NULL DEFAULT false;
CREATE INDEX presence_stripe_events_subscription_created
  ON app.presence_admission_stripe_events(tenant_id, stripe_subscription_id, stripe_created_at)
  WHERE stripe_created_at IS NOT NULL;

DO $$
DECLARE
  binding record;
  command text;
  condition text;
BEGIN
  FOR binding IN
    SELECT * FROM (VALUES
      ('presence_people','SELECT, INSERT, UPDATE','{house,haus,door,stripe,visit,onboarding}'),
      ('presence_person_emails','SELECT, INSERT','{house,stripe,visit,onboarding}'),
      ('presence_person_facial_ids','SELECT, INSERT','{house,haus,door}'),
      ('presence_events','SELECT, INSERT','{house,haus,visit}'),
      ('presence_haus_access_events','SELECT, INSERT','{haus}'),
      ('presence_face_clock_ins','SELECT, INSERT, UPDATE','{haus}'),
      ('presence_door_sync_nonces','SELECT, INSERT, DELETE','{door}'),
      ('presence_door_sync_receipts','SELECT, INSERT','{door}'),
      ('presence_door_sync_exceptions','SELECT, INSERT, UPDATE','{door}'),
      ('presence_door_access_jobs','SELECT, INSERT, UPDATE','{door,stripe}'),
      ('presence_person_photos','SELECT, INSERT, DELETE','{house}'),
      ('presence_admission_stripe_events','SELECT, INSERT','{stripe}'),
      ('presence_admission_audits','INSERT','{door,stripe,onboarding}'),
      ('presence_admission_audits','SELECT','{stripe}'),
      ('presence_admission_exceptions','SELECT, INSERT','{stripe}'),
      ('presence_luma_grants','SELECT, INSERT, UPDATE','{stripe,onboarding}'),
      ('presence_luma_revokes','SELECT, INSERT, UPDATE','{stripe}'),
      ('presence_onboarding_invites','SELECT, INSERT, UPDATE','{stripe,onboarding}'),
      ('presence_onboarding_replacement_invites','SELECT, INSERT, UPDATE','{onboarding}'),
      ('presence_registered_guests','SELECT, INSERT, UPDATE','{visit}'),
      ('presence_rate_limits','SELECT, INSERT','{visit}')
    ) AS bindings(relation, privileges, scopes)
  LOOP
    EXECUTE format('GRANT %s ON app.%I TO fv_founder_village_app_api', binding.privileges, binding.relation);
    condition := format('app.presence_route(tenant_id, %L::text[])', binding.scopes);
    FOREACH command IN ARRAY string_to_array(binding.privileges, ', ') LOOP
      EXECUTE format('CREATE POLICY %I ON app.%I FOR %s TO fv_founder_village_app_api %s',
        'presence_route_' || lower(command), binding.relation, command,
        CASE WHEN command = 'INSERT' THEN 'WITH CHECK' ELSE 'USING' END || ' (' || condition || ')');
    END LOOP;
  END LOOP;
END
$$;

GRANT SELECT (id, tenant_id, asset, code, expires_at), UPDATE (code, expires_at)
  ON app.entrance_tablets TO fv_founder_village_app_api;
CREATE POLICY presence_visit_tablet ON app.entrance_tablets TO fv_founder_village_app_api
  USING (app.presence_route(tenant_id, '{visit}') AND asset = 'founder-haus');
