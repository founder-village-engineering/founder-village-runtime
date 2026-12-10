-- The API uses the same tenant/company authorization predicate for writes as for reads.
DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'presence_people', 'presence_events', 'presence_atlas_relationships', 'presence_atlas_intros',
    'presence_atlas_imports', 'presence_atlas_import_rows', 'presence_atlas_import_intros',
    'banco_people', 'banco_entries'
  ] LOOP
    EXECUTE format('GRANT INSERT ON app.%I TO fv_founder_village_app_api', relation);
    EXECUTE format('CREATE POLICY operations_insert ON app.%I FOR INSERT TO fv_founder_village_app_api
      WITH CHECK (app.is_member_platform_admin(tenant_id))', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY[
    'presence_people', 'presence_events', 'presence_registered_guests', 'presence_face_clock_ins',
    'presence_atlas_relationships', 'presence_atlas_intros', 'presence_atlas_imports',
    'presence_atlas_import_rows', 'presence_atlas_import_intros', 'banco_people', 'banco_entries'
  ] LOOP
    EXECUTE format('GRANT UPDATE ON app.%I TO fv_founder_village_app_api', relation);
    EXECUTE format('CREATE POLICY operations_update ON app.%I FOR UPDATE TO fv_founder_village_app_api
      USING (app.is_member_platform_admin(tenant_id)) WITH CHECK (app.is_member_platform_admin(tenant_id))', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY[
    'presence_events', 'presence_registered_guests', 'presence_atlas_intros', 'banco_entries'
  ] LOOP
    EXECUTE format('GRANT DELETE ON app.%I TO fv_founder_village_app_api', relation);
    EXECUTE format('CREATE POLICY operations_delete ON app.%I FOR DELETE TO fv_founder_village_app_api
      USING (app.is_member_platform_admin(tenant_id))', relation);
  END LOOP;
  FOREACH relation IN ARRAY ARRAY[
    'presence_admin_audits', 'presence_admission_audits', 'presence_atlas_audits', 'banco_audits',
    'presence_onboarding_invites', 'presence_door_access_jobs', 'presence_person_photos'
  ] LOOP
    EXECUTE format('GRANT INSERT ON app.%I TO fv_founder_village_app_api', relation);
    EXECUTE format('CREATE POLICY operations_insert ON app.%I FOR INSERT TO fv_founder_village_app_api
      WITH CHECK (app.is_member_platform_admin(tenant_id))', relation);
  END LOOP;
END $$;

GRANT DELETE ON app.presence_person_photos TO fv_founder_village_app_api;
CREATE POLICY operations_delete ON app.presence_person_photos FOR DELETE TO fv_founder_village_app_api
  USING (app.is_member_platform_admin(tenant_id));

GRANT UPDATE (presence_event_id) ON app.presence_haus_access_events TO fv_founder_village_app_api;
CREATE POLICY operations_detach_event ON app.presence_haus_access_events FOR UPDATE TO fv_founder_village_app_api
  USING (app.is_member_platform_admin(tenant_id))
  WITH CHECK (app.is_member_platform_admin(tenant_id) AND presence_event_id IS NULL);

ALTER TABLE app.presence_admin_audits DROP CONSTRAINT presence_admin_audits_action_check;
ALTER TABLE app.presence_admin_audits ADD CHECK (action IN (
  'visit_update', 'visit_delete', 'guest_update', 'guest_delete', 'person_delete',
  'visit_create', 'person_create', 'person_update', 'person_link', 'photo_update', 'face_clock_retry'
));

CREATE FUNCTION app.invalidate_operations_invites(t uuid,p uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  IF NOT app.is_member_platform_admin(t) THEN
    RAISE insufficient_privilege;
  END IF;
  UPDATE app.presence_onboarding_invites SET used_at=now()
    WHERE tenant_id=t AND person_id=p AND used_at IS NULL;
END
$$;
REVOKE ALL ON FUNCTION app.invalidate_operations_invites(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.invalidate_operations_invites(uuid,uuid) TO fv_founder_village_app_api;

CREATE FUNCTION app.operations_has_invite(t uuid,p uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT app.is_member_platform_admin(t) AND EXISTS (
    SELECT 1 FROM app.presence_onboarding_invites
    WHERE tenant_id=t AND person_id=p AND token_hash IS NOT NULL
  )
$$;
REVOKE ALL ON FUNCTION app.operations_has_invite(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operations_has_invite(uuid,uuid) TO fv_founder_village_app_api;

CREATE FUNCTION app.operations_banco_service(t uuid) RETURNS boolean
LANGUAGE sql STABLE SET search_path=pg_catalog AS $$
  SELECT t::text=current_setting('fv.tenant', true)
    AND current_setting('fv.banco_scope', true) IN ('bot','face')
    AND current_setting('fv.banco_verified', true)='1'
$$;
REVOKE ALL ON FUNCTION app.operations_banco_service(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operations_banco_service(uuid) TO fv_founder_village_app_api;

CREATE POLICY operations_banco_service_read ON app.banco_people FOR SELECT TO fv_founder_village_app_api
  USING (app.operations_banco_service(tenant_id));
CREATE POLICY operations_banco_service_read ON app.banco_entries FOR SELECT TO fv_founder_village_app_api
  USING (app.operations_banco_service(tenant_id));
CREATE POLICY operations_banco_service_insert ON app.banco_entries FOR INSERT TO fv_founder_village_app_api
  WITH CHECK (app.operations_banco_service(tenant_id));
CREATE POLICY operations_banco_service_update ON app.banco_entries FOR UPDATE TO fv_founder_village_app_api
  USING (app.operations_banco_service(tenant_id)) WITH CHECK (app.operations_banco_service(tenant_id));
CREATE POLICY operations_banco_service_audit ON app.banco_audits FOR INSERT TO fv_founder_village_app_api
  WITH CHECK (app.operations_banco_service(tenant_id) AND actor_type=current_setting('fv.banco_scope', true) AND actor_member_id IS NULL);

GRANT SELECT, INSERT ON app.banco_auth_attempts TO fv_founder_village_app_api;
CREATE POLICY operations_banco_attempt_read ON app.banco_auth_attempts FOR SELECT TO fv_founder_village_app_api
  USING (tenant_id::text=current_setting('fv.tenant', true) AND split_part(scope,'-',1)=current_setting('fv.banco_scope', true));
CREATE POLICY operations_banco_attempt_insert ON app.banco_auth_attempts FOR INSERT TO fv_founder_village_app_api
  WITH CHECK (tenant_id::text=current_setting('fv.tenant', true) AND split_part(scope,'-',1)=current_setting('fv.banco_scope', true));
