-- An imported member can exist before R-07 links a verified OIDC actor.
ALTER TABLE app.members ALTER COLUMN actor DROP NOT NULL;
ALTER TABLE app.companies ADD COLUMN slug text, ADD UNIQUE (tenant_id, slug);

CREATE TABLE app.member_platform_details (
  tenant_id uuid NOT NULL,
  member_id uuid NOT NULL,
  profile_image_object_key text,
  privy_wallet_address text,
  member_since date,
  kyc_status text CHECK (kyc_status IN ('required', 'pending', 'verified')),
  token_balance_units numeric NOT NULL DEFAULT 0 CHECK (
    token_balance_units::text ~ '^[0-9]+$'
  ),
  PRIMARY KEY (tenant_id, member_id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_platform_wallet ON app.member_platform_details(tenant_id, privy_wallet_address)
  WHERE privy_wallet_address IS NOT NULL;

CREATE TABLE app.company_platform_details (
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  stripe_customer_id text NOT NULL,
  PRIMARY KEY (tenant_id, company_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.companies(tenant_id, id)
);

CREATE TABLE app.company_memberships (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  company_id uuid NOT NULL,
  member_id uuid NOT NULL,
  role text NOT NULL CHECK (role IN ('owner', 'admin', 'member', 'viewer')),
  status text NOT NULL CHECK (status IN ('active', 'invited', 'disabled')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, company_id, member_id),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.companies(tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX company_memberships_member ON app.company_memberships(tenant_id, member_id);

CREATE TABLE app.member_access (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  member_id uuid NOT NULL,
  email text NOT NULL,
  role text NOT NULL CHECK (role IN ('admin', 'member', 'investor')),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  requested_at timestamptz NOT NULL DEFAULT now(),
  approved_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, member_id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_access_status ON app.member_access(tenant_id, status, updated_at);

CREATE TABLE app.member_access_requests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  member_id uuid NOT NULL,
  email text NOT NULL,
  display_name text,
  profile_image_object_key text,
  category text CHECK (category IN ('visitor', 'founder_in_residence')),
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected', 'revoked')),
  directory_card jsonb CHECK (jsonb_typeof(directory_card) = 'object'),
  requested_at timestamptz NOT NULL DEFAULT now(),
  reviewed_at timestamptz,
  reviewed_by uuid,
  review_note text,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id),
  FOREIGN KEY (tenant_id, reviewed_by) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_access_requests_status ON app.member_access_requests(tenant_id, status, updated_at);
CREATE INDEX member_access_requests_member ON app.member_access_requests(tenant_id, member_id);

CREATE TABLE app.member_invites (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  email text NOT NULL,
  roles text[] CHECK (roles <@ ARRAY['admin', 'founder_in_residence', 'visitor']),
  status text NOT NULL CHECK (status IN ('active', 'claimed', 'revoked')),
  invited_by uuid NOT NULL,
  invite_note text NOT NULL,
  idempotency_key text NOT NULL,
  claimed_by uuid,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, invited_by, idempotency_key),
  FOREIGN KEY (tenant_id, invited_by) REFERENCES app.members(tenant_id, id),
  FOREIGN KEY (tenant_id, claimed_by) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_invites_email ON app.member_invites(tenant_id, lower(email));

CREATE TABLE app.member_admin_grants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  email text NOT NULL,
  status text NOT NULL CHECK (status IN ('active', 'claimed', 'revoked')),
  granted_by uuid NOT NULL,
  claimed_by uuid,
  claimed_at timestamptz,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, granted_by) REFERENCES app.members(tenant_id, id),
  FOREIGN KEY (tenant_id, claimed_by) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_admin_grants_email ON app.member_admin_grants(tenant_id, lower(email));

CREATE TABLE app.member_applications (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  name text NOT NULL,
  email text NOT NULL,
  phone text,
  x_profile text,
  linkedin_profile text,
  instagram_profile text,
  github_handle text,
  working_on text NOT NULL,
  background text,
  why_joining text NOT NULL,
  membership_tier text NOT NULL CHECK (membership_tier IN ('nomadic-founder', 'founder-in-residence')),
  referral_code text NOT NULL,
  sms_opt_in boolean NOT NULL,
  marketing_opt_in boolean NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'approved', 'rejected')),
  submission_count integer NOT NULL CHECK (submission_count > 0),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  internal_note text,
  internal_note_updated_at timestamptz,
  internal_note_updated_by uuid,
  FOREIGN KEY (tenant_id, internal_note_updated_by) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_applications_email ON app.member_applications(tenant_id, lower(email));
CREATE INDEX member_applications_status ON app.member_applications(tenant_id, status, updated_at);

CREATE TABLE app.member_contact_messages (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  name text NOT NULL,
  email text NOT NULL,
  message text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE app.member_kyc_checks (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  member_id uuid NOT NULL,
  provider text NOT NULL CHECK (provider IN ('didit')),
  status text NOT NULL CHECK (status IN (
    'required', 'not_started', 'in_progress', 'in_review', 'verified', 'declined', 'expired', 'error'
  )),
  provider_session_id text,
  provider_workflow_id text,
  required_at timestamptz NOT NULL,
  started_at timestamptz,
  verified_at timestamptz,
  last_checked_at timestamptz,
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, provider, provider_session_id),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_kyc_checks_member ON app.member_kyc_checks(tenant_id, member_id);

CREATE TABLE app.member_audit_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  company_id uuid,
  actor_member_id uuid,
  kind text NOT NULL,
  entity_type text NOT NULL,
  entity_id text,
  metadata jsonb,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, company_id) REFERENCES app.companies(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_audit_events_company ON app.member_audit_events(tenant_id, company_id, created_at);

CREATE TABLE app.member_access_audits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  request_id uuid NOT NULL,
  actor_member_id uuid NOT NULL,
  previous_status text NOT NULL CHECK (previous_status IN ('pending', 'approved', 'rejected', 'revoked')),
  next_status text NOT NULL CHECK (next_status IN ('pending', 'approved', 'rejected', 'revoked')),
  note text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, actor_member_id, idempotency_key),
  FOREIGN KEY (tenant_id, request_id) REFERENCES app.member_access_requests(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_access_audits_request ON app.member_access_audits(tenant_id, request_id, created_at);

CREATE TABLE app.member_balance_audits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  member_id uuid NOT NULL,
  actor_member_id uuid NOT NULL,
  previous_token_balance_units numeric NOT NULL CHECK (previous_token_balance_units::text ~ '^[0-9]+$'),
  next_token_balance_units numeric NOT NULL CHECK (next_token_balance_units::text ~ '^[0-9]+$'),
  reason text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, actor_member_id, idempotency_key),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_balance_audits_member ON app.member_balance_audits(tenant_id, member_id, created_at);

CREATE TABLE app.member_since_audits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  member_id uuid NOT NULL,
  actor_member_id uuid NOT NULL,
  previous_member_since date,
  next_member_since date NOT NULL,
  reason text NOT NULL,
  idempotency_key text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, actor_member_id, idempotency_key),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id),
  FOREIGN KEY (tenant_id, actor_member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX member_since_audits_member ON app.member_since_audits(tenant_id, member_id, created_at);

CREATE TABLE app.member_calendar (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  title text NOT NULL,
  starts_at timestamptz NOT NULL,
  ends_at timestamptz NOT NULL,
  venue text NOT NULL,
  url text NOT NULL
);
CREATE INDEX member_calendar_starts ON app.member_calendar(tenant_id, starts_at);

CREATE TABLE app.member_announcements (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  title text NOT NULL,
  body text NOT NULL,
  week text NOT NULL
);
CREATE INDEX member_announcements_week ON app.member_announcements(tenant_id, week);

CREATE TABLE app.member_bounties (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  key text NOT NULL,
  title text NOT NULL,
  description text NOT NULL,
  audience text NOT NULL CHECK (audience IN ('guest', 'member')),
  status text NOT NULL CHECK (status IN ('draft', 'published')),
  action_url text NOT NULL,
  deleted_at timestamptz,
  version integer NOT NULL,
  UNIQUE (tenant_id, key)
);

CREATE TABLE app.entrance_tablets (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  asset text NOT NULL CHECK (asset IN ('founder-haus')),
  device_hash text NOT NULL,
  enrolled_by uuid NOT NULL,
  code text,
  expires_at timestamptz,
  last_code text,
  last_person uuid,
  welcome_until timestamptz,
  UNIQUE (tenant_id, asset),
  FOREIGN KEY (tenant_id, enrolled_by) REFERENCES app.members(tenant_id, id),
  FOREIGN KEY (tenant_id, last_person) REFERENCES app.members(tenant_id, id)
);

CREATE TABLE app.kiosk_settings (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  asset text NOT NULL CHECK (asset IN ('founder-haus')),
  whatsapp_url text NOT NULL,
  google_review_url text NOT NULL,
  luma_url text NOT NULL,
  wifi_ssid text NOT NULL,
  wifi_password text NOT NULL,
  UNIQUE (tenant_id, asset)
);

CREATE TABLE app.kiosk_sessions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  legacy_id text NOT NULL CHECK (legacy_id ~ '^[A-Za-z0-9_-]{43}$'),
  status text NOT NULL CHECK (status IN ('pending', 'complete', 'expired')),
  created_at timestamptz NOT NULL,
  expires_at timestamptz NOT NULL CHECK (expires_at >= created_at),
  completed_at timestamptz,
  platform_claim text CHECK (platform_claim ~ '^[a-f0-9]{64}$'),
  UNIQUE (tenant_id, legacy_id)
);

CREATE TABLE app.member_check_ins (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  day date NOT NULL,
  person text NOT NULL,
  asset text NOT NULL,
  recorded_by uuid,
  visitor jsonb CHECK (jsonb_typeof(visitor) = 'object'),
  UNIQUE (tenant_id, day, person, asset),
  FOREIGN KEY (tenant_id, recorded_by) REFERENCES app.members(tenant_id, id)
);

CREATE FUNCTION app.is_member_platform_admin(t uuid) RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
  SELECT t::text = current_setting('fv.tenant', true) AND app.is_member(t)
    AND EXISTS (
      SELECT 1
      FROM app.members m
      JOIN app.company_memberships cm ON (cm.tenant_id, cm.member_id) = (m.tenant_id, m.id)
      JOIN app.companies c ON (c.tenant_id, c.id) = (cm.tenant_id, cm.company_id)
      WHERE m.tenant_id = t AND m.actor = current_setting('fv.actor', true)
        AND m.status = 'active' AND c.slug = 'founder-village'
        AND cm.status = 'active' AND cm.role IN ('owner', 'admin')
    )
$$;
REVOKE ALL ON FUNCTION app.is_member_platform_admin(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.is_member_platform_admin(uuid) TO fv_founder_village_app_api;

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'member_platform_details', 'company_platform_details', 'company_memberships', 'member_access', 'member_access_requests',
    'member_invites', 'member_admin_grants', 'member_applications', 'member_contact_messages',
    'member_kyc_checks', 'member_audit_events', 'member_access_audits', 'member_balance_audits',
    'member_since_audits', 'member_calendar', 'member_announcements', 'member_bounties',
    'entrance_tablets', 'kiosk_settings', 'kiosk_sessions', 'member_check_ins'
  ] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY platform_migrator ON app.%I TO fv_founder_village_app_migrator USING (true)', relation);
    EXECUTE format('CREATE POLICY platform_admin_read ON app.%I FOR SELECT TO fv_founder_village_app_api
      USING (app.is_member_platform_admin(tenant_id))', relation);
    EXECUTE format('GRANT SELECT ON app.%I TO fv_founder_village_app_api', relation);
  END LOOP;

  FOREACH relation IN ARRAY ARRAY['member_platform_details', 'company_memberships', 'member_access', 'member_kyc_checks'] LOOP
    EXECUTE format('CREATE POLICY platform_self_read ON app.%I FOR SELECT TO fv_founder_village_app_api
      USING (member_id = app.current_member_id(tenant_id))', relation);
  END LOOP;
END
$$;

CREATE POLICY platform_content_member ON app.member_calendar FOR SELECT TO fv_founder_village_app_api
  USING (tenant_id::text = current_setting('fv.tenant', true) AND app.is_member(tenant_id));
CREATE POLICY platform_content_member ON app.member_announcements FOR SELECT TO fv_founder_village_app_api
  USING (tenant_id::text = current_setting('fv.tenant', true) AND app.is_member(tenant_id));
CREATE POLICY platform_content_member ON app.member_bounties FOR SELECT TO fv_founder_village_app_api
  USING (tenant_id::text = current_setting('fv.tenant', true) AND app.is_member(tenant_id)
    AND status = 'published' AND deleted_at IS NULL);
