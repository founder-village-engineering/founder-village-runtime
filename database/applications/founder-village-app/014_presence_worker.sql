CREATE TABLE app.presence_maintenance_runs (
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  due_at timestamptz NOT NULL,
  PRIMARY KEY (tenant_id, due_at)
);
ALTER TABLE app.presence_maintenance_runs ENABLE ROW LEVEL SECURITY;
ALTER TABLE app.presence_maintenance_runs FORCE ROW LEVEL SECURITY;
CREATE POLICY presence_maintenance_migrator ON app.presence_maintenance_runs
  TO fv_founder_village_app_migrator USING (true);

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'presence_maintenance_runs', 'presence_people', 'presence_events',
    'presence_admission_audits', 'presence_admission_exceptions',
    'presence_membership_reminders', 'presence_luma_grants', 'presence_luma_revokes',
    'presence_door_access_jobs', 'presence_face_clock_ins'
  ] LOOP
    EXECUTE format('CREATE POLICY presence_worker ON app.%I TO fv_founder_village_app_worker
      USING (tenant_id = %L::uuid)', relation, 'a7c22ce4-dcee-442c-b809-7eb9b14a5d53');
  END LOOP;
END $$;

GRANT SELECT, INSERT ON app.presence_maintenance_runs, app.presence_events
  TO fv_founder_village_app_worker;
GRANT SELECT ON app.presence_people, app.presence_luma_grants, app.presence_luma_revokes,
  app.presence_door_access_jobs, app.presence_membership_reminders,
  app.presence_admission_exceptions, app.presence_face_clock_ins
  TO fv_founder_village_app_worker;
GRANT UPDATE (admission_status, active, updated_at) ON app.presence_people
  TO fv_founder_village_app_worker;
GRANT INSERT ON app.presence_admission_audits, app.presence_admission_exceptions,
  app.presence_luma_revokes, app.presence_door_access_jobs, app.presence_membership_reminders
  TO fv_founder_village_app_worker;
GRANT UPDATE (resolved_at) ON app.presence_admission_exceptions TO fv_founder_village_app_worker;
GRANT UPDATE (status, attempts, updated_at, http_status, luma_membership_id)
  ON app.presence_luma_grants TO fv_founder_village_app_worker;
GRANT UPDATE (status, attempts, updated_at, http_status, last_error, next_attempt_at)
  ON app.presence_luma_revokes TO fv_founder_village_app_worker;
GRANT UPDATE (change, status, facial_id, updated_at)
  ON app.presence_door_access_jobs TO fv_founder_village_app_worker;
GRANT UPDATE (term_ends_at, lease_until, sent_at)
  ON app.presence_membership_reminders TO fv_founder_village_app_worker;
GRANT UPDATE (status, attempts, updated_at, hub_status, last_error)
  ON app.presence_face_clock_ins TO fv_founder_village_app_worker;
