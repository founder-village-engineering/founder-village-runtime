-- R-05: Members Atlas and Banco de Horas. The existing admin predicate
-- governs human reads; writes and Banco's server-side auth history stay
-- migrator-only until the runtime routes are implemented.
CREATE TABLE app.presence_atlas_relationships (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('not-contacted', 'scheduled', 'met', 'follow-up')),
  met_date date,
  scheduled_at timestamp,
  notes text NOT NULL,
  discovery text NOT NULL,
  answers text[] NOT NULL,
  nps integer CHECK (nps BETWEEN 0 AND 10),
  next_steps text NOT NULL,
  imported_script_checks jsonb CHECK (jsonb_typeof(imported_script_checks) = 'object'),
  source_atlas_id text,
  source_updated_at text,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  updated_by uuid NOT NULL,
  UNIQUE (tenant_id, person_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id),
  FOREIGN KEY (tenant_id, updated_by) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX presence_atlas_relationships_status ON app.presence_atlas_relationships(tenant_id, status, updated_at);

CREATE TABLE app.presence_atlas_intros (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_a uuid NOT NULL,
  person_b uuid NOT NULL,
  title text NOT NULL,
  why text NOT NULL,
  made boolean NOT NULL,
  made_at timestamptz,
  source text NOT NULL CHECK (source IN ('admin', 'atlas_import')),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  CHECK (person_a <> person_b),
  FOREIGN KEY (tenant_id, person_a) REFERENCES app.presence_people(tenant_id, id),
  FOREIGN KEY (tenant_id, person_b) REFERENCES app.presence_people(tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES app.members(tenant_id, id)
);
CREATE UNIQUE INDEX presence_atlas_intros_pair
  ON app.presence_atlas_intros(tenant_id, LEAST(person_a, person_b), GREATEST(person_a, person_b));
CREATE INDEX presence_atlas_intros_person_a ON app.presence_atlas_intros(tenant_id, person_a);
CREATE INDEX presence_atlas_intros_person_b ON app.presence_atlas_intros(tenant_id, person_b);
CREATE INDEX presence_atlas_intros_updated ON app.presence_atlas_intros(tenant_id, updated_at);

CREATE TABLE app.presence_atlas_imports (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  file_name text NOT NULL,
  exported_at text,
  status text NOT NULL CHECK (status IN ('open', 'closed')),
  rows integer NOT NULL CHECK (rows >= 0),
  intros integer NOT NULL CHECK (intros >= 0),
  created_by uuid NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, created_by) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX presence_atlas_imports_created ON app.presence_atlas_imports(tenant_id, created_at);

CREATE TABLE app.presence_atlas_import_rows (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  import_id uuid NOT NULL,
  atlas_id text NOT NULL,
  name_hint text NOT NULL,
  intro_only boolean,
  state text NOT NULL CHECK (state IN ('pending', 'applied', 'skipped')),
  record jsonb NOT NULL CHECK (jsonb_typeof(record) = 'object'),
  person_id uuid,
  resolved_by uuid,
  resolved_at timestamptz,
  FOREIGN KEY (tenant_id, import_id) REFERENCES app.presence_atlas_imports(tenant_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id),
  FOREIGN KEY (tenant_id, resolved_by) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX presence_atlas_import_rows_atlas ON app.presence_atlas_import_rows(tenant_id, import_id, atlas_id);
CREATE INDEX presence_atlas_import_rows_person ON app.presence_atlas_import_rows(tenant_id, import_id, person_id);

CREATE TABLE app.presence_atlas_import_intros (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  import_id uuid NOT NULL,
  atlas_a text NOT NULL,
  atlas_b text NOT NULL,
  applied boolean NOT NULL,
  FOREIGN KEY (tenant_id, import_id) REFERENCES app.presence_atlas_imports(tenant_id, id)
);
CREATE INDEX presence_atlas_import_intros_applied ON app.presence_atlas_import_intros(tenant_id, import_id, applied);

CREATE TABLE app.presence_atlas_audits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  at timestamptz NOT NULL,
  actor_member_id uuid NOT NULL,
  action text NOT NULL CHECK (action IN (
    'relationship_update', 'intro_create', 'intro_update', 'intro_delete', 'import_stage', 'import_match', 'import_skip'
  )),
  person_id uuid,
  -- An audit can outlive its introduction.
  intro_id uuid,
  import_id uuid,
  atlas_id text,
  fields text[] NOT NULL,
  FOREIGN KEY (tenant_id, actor_member_id) REFERENCES app.members(tenant_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id),
  FOREIGN KEY (tenant_id, import_id) REFERENCES app.presence_atlas_imports(tenant_id, id)
);
CREATE INDEX presence_atlas_audits_at ON app.presence_atlas_audits(tenant_id, at);
CREATE INDEX presence_atlas_audits_person ON app.presence_atlas_audits(tenant_id, person_id, at);
CREATE INDEX presence_atlas_audits_import ON app.presence_atlas_audits(tenant_id, import_id, at);

CREATE TABLE app.banco_people (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  slug text NOT NULL,
  name text NOT NULL,
  daily_target_minutes integer NOT NULL,
  start_date date NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id, slug)
);

CREATE TABLE app.banco_entries (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_id text,
  person_slug text NOT NULL,
  entry_date date NOT NULL,
  entrada1 time,
  saida1 time,
  entrada2 time,
  saida2 time,
  obs text NOT NULL,
  pay_minutes integer NOT NULL CHECK (pay_minutes >= 0),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id, person_slug, entry_date),
  FOREIGN KEY (tenant_id, person_slug) REFERENCES app.banco_people(tenant_id, slug)
);
CREATE INDEX banco_entries_source ON app.banco_entries(tenant_id, source_id) WHERE source_id IS NOT NULL;

CREATE TABLE app.banco_audits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  person_slug text NOT NULL,
  action text NOT NULL CHECK (action IN (
    'clock', 'punch', 'upsert_entry', 'delete_entry', 'update_settings', 'upsert_person', 'face_clock'
  )),
  actor_type text NOT NULL CHECK (actor_type IN ('admin', 'bot', 'face', 'import')),
  actor_member_id uuid,
  entry_date date,
  summary text NOT NULL,
  before jsonb,
  after jsonb,
  at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, actor_member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX banco_audits_person ON app.banco_audits(tenant_id, person_slug, at);
CREATE INDEX banco_audits_at ON app.banco_audits(tenant_id, at);

CREATE TABLE app.banco_auth_attempts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  scope text NOT NULL CHECK (scope IN ('bot-auth', 'bot-rate', 'face-auth', 'face-rate')),
  key text NOT NULL,
  success boolean NOT NULL,
  at timestamptz NOT NULL
);
CREATE INDEX banco_auth_attempts_scope_key_at ON app.banco_auth_attempts(tenant_id, scope, key, at);

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'presence_atlas_relationships', 'presence_atlas_intros', 'presence_atlas_imports',
    'presence_atlas_import_rows', 'presence_atlas_import_intros', 'presence_atlas_audits',
    'banco_people', 'banco_entries', 'banco_audits', 'banco_auth_attempts'
  ] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY atlas_banco_migrator ON app.%I TO fv_founder_village_app_migrator USING (true)', relation);
    IF relation <> 'banco_auth_attempts' THEN
      EXECUTE format('CREATE POLICY atlas_banco_admin_read ON app.%I FOR SELECT TO fv_founder_village_app_api
        USING (app.is_member_platform_admin(tenant_id))', relation);
      EXECUTE format('GRANT SELECT ON app.%I TO fv_founder_village_app_api', relation);
    END IF;
  END LOOP;
END
$$;
