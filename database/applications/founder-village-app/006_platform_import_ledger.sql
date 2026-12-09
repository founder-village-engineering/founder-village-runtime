-- Operator-only reconciliation for importing the Founder Village Platform
-- Convex export (member platform, Presence, CRM, Atlas and Banco de Horas).
-- Application, worker and Hasura roles receive no grants.
CREATE TABLE app.platform_import_batches (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_deployment text NOT NULL CHECK (source_deployment ~ '^[a-z0-9-]{1,64}$'),
  export_digest text NOT NULL CHECK (export_digest ~ '^[a-f0-9]{64}$'),
  table_counts jsonb NOT NULL CHECK (jsonb_typeof(table_counts) = 'object'),
  imported_at timestamptz NOT NULL DEFAULT now(),
  imported_by name NOT NULL DEFAULT session_user,
  UNIQUE (tenant_id,source_deployment,export_digest)
);

-- Stable Convex document ID -> runtime row ID, so reruns update rather than
-- duplicate and cross-table references can be rewritten deterministically.
CREATE TABLE app.platform_import_ids (
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_table text NOT NULL CHECK (source_table ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$'),
  source_id text NOT NULL CHECK (length(source_id) BETWEEN 1 AND 128),
  target_id uuid NOT NULL,
  batch_id uuid NOT NULL REFERENCES app.platform_import_batches(id),
  PRIMARY KEY (tenant_id,source_table,source_id),
  UNIQUE (tenant_id,source_table,target_id)
);

-- Convex Auth users -> runtime OIDC actors. A user stays pending until an
-- operator links a verified, unambiguous identity; conflicts never auto-merge.
CREATE TABLE app.platform_import_identities (
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_user_id text NOT NULL CHECK (length(source_user_id) BETWEEN 1 AND 128),
  state text NOT NULL CHECK (state IN ('pending','linked','conflict','skipped')),
  actor text CHECK (length(actor) BETWEEN 1 AND 512),
  batch_id uuid NOT NULL REFERENCES app.platform_import_batches(id),
  linked_at timestamptz,
  PRIMARY KEY (tenant_id,source_user_id),
  UNIQUE (tenant_id,actor),
  FOREIGN KEY (tenant_id,actor) REFERENCES app.memberships(tenant_id,actor),
  CHECK ((state = 'linked') = (actor IS NOT NULL)),
  CHECK ((state = 'linked') = (linked_at IS NOT NULL))
);
