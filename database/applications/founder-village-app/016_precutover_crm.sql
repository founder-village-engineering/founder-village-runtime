DO $$
DECLARE relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY['presence_person_emails', 'presence_person_facial_ids'] LOOP
    EXECUTE format('GRANT SELECT, INSERT, UPDATE, DELETE ON app.%I TO fv_founder_village_app_api', relation);
    EXECUTE format('CREATE POLICY operations_directory ON app.%I FOR ALL TO fv_founder_village_app_api
      USING (app.is_member_platform_admin(tenant_id)) WITH CHECK (app.is_member_platform_admin(tenant_id))', relation);
  END LOOP;
END $$;

GRANT DELETE ON app.presence_people TO fv_founder_village_app_api;
CREATE POLICY operations_delete_guest ON app.presence_people FOR DELETE TO fv_founder_village_app_api
  USING (app.is_member_platform_admin(tenant_id) AND kind='guest' AND member_id IS NULL
    AND external_id IS NULL AND facial_id IS NULL AND admission_status IS NULL
    AND stripe_customer_id IS NULL AND stripe_subscription_id IS NULL AND selfie_object_key IS NULL);

CREATE FUNCTION app.operations_guest_deletable(t uuid,p uuid,events uuid[]) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path=pg_catalog,app AS $$
  SELECT app.is_member_platform_admin(t) AND EXISTS (
    SELECT 1 FROM app.presence_people WHERE tenant_id=t AND id=p AND kind='guest'
      AND member_id IS NULL AND external_id IS NULL AND facial_id IS NULL AND admission_status IS NULL
      AND stripe_customer_id IS NULL AND stripe_subscription_id IS NULL AND selfie_object_key IS NULL
  ) AND NOT EXISTS (
    SELECT 1 FROM app.presence_events WHERE tenant_id=t AND
      ((person_id=p AND NOT id=ANY(events)) OR host_person_id=p)
    UNION ALL SELECT 1 FROM app.presence_person_facial_ids WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_haus_access_events WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_door_sync_exceptions WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_door_access_jobs WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_admission_exceptions WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_onboarding_invites WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_membership_reminders WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_luma_grants WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_luma_revokes WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_leads WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_face_clock_ins WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_member_credentials WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_atlas_relationships WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_atlas_intros WHERE tenant_id=t AND p IN (person_a,person_b)
    UNION ALL SELECT 1 FROM app.presence_atlas_import_rows WHERE tenant_id=t AND person_id=p
    UNION ALL SELECT 1 FROM app.presence_atlas_audits WHERE tenant_id=t AND person_id=p
  )
$$;
REVOKE ALL ON FUNCTION app.operations_guest_deletable(uuid,uuid,uuid[]) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.operations_guest_deletable(uuid,uuid,uuid[]) TO fv_founder_village_app_api;
