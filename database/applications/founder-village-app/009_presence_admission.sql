-- R-04: Presence admission, onboarding, leads and queues. The migrator
-- imports queue state; processing and application writes are added separately.
-- Preserve historical references even when their original rows no longer exist.

CREATE TABLE app.presence_admin_audits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_id text,
  at timestamptz NOT NULL,
  actor text NOT NULL,
  source_actor_user_id text,
  action text NOT NULL CHECK (action IN ('visit_update', 'visit_delete', 'guest_update', 'guest_delete', 'person_delete')),
  event_ref text,
  person_ref text,
  person_name text,
  fields text[] NOT NULL,
  outcome text NOT NULL CHECK (outcome IN ('updated', 'events', 'events_and_guest', 'deleted')),
  visits_deleted integer CHECK (visits_deleted >= 0),
  UNIQUE (tenant_id, source_id),
  FOREIGN KEY (tenant_id, source_actor_user_id) REFERENCES app.platform_import_identities(tenant_id, source_user_id)
);
CREATE INDEX presence_admin_audits_at ON app.presence_admin_audits(tenant_id, at);
CREATE INDEX presence_admin_audits_person ON app.presence_admin_audits(tenant_id, person_ref, at);

CREATE TABLE app.presence_admission_audits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_id text,
  at timestamptz NOT NULL,
  actor text NOT NULL,
  source_actor_user_id text,
  action text NOT NULL CHECK (action IN (
    'status_change', 'exception_opened', 'exception_resolved', 'payment_recorded', 'consent_recorded',
    'door_confirmed', 'access_revoked', 'backfill', 'luma_synced', 'luma_sync_failed', 'onboarding_reset',
    'term_extended'
  )),
  person_ref text NOT NULL,
  from_status text CHECK (from_status IN (
    'pending_payment', 'pending_photo', 'photo_review', 'door_enrollment_pending', 'id_sync_pending',
    'access_active', 'access_expired'
  )),
  to_status text CHECK (to_status IN (
    'pending_payment', 'pending_photo', 'photo_review', 'door_enrollment_pending', 'id_sync_pending',
    'access_active', 'access_expired'
  )),
  UNIQUE (tenant_id, source_id),
  FOREIGN KEY (tenant_id, source_actor_user_id) REFERENCES app.platform_import_identities(tenant_id, source_user_id)
);
CREATE INDEX presence_admission_audits_person ON app.presence_admission_audits(tenant_id, person_ref, at);

CREATE TABLE app.presence_identity_conflicts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_id text,
  at timestamptz NOT NULL,
  kind text NOT NULL CHECK (kind IN (
    'email_phone_split', 'phone_ambiguous', 'email_duplicate', 'phone_held', 'email_unusable', 'merge_phone_left'
  )),
  email_person_ref text,
  phone_person_ref text,
  kept_person_ref text,
  person_refs text[] NOT NULL,
  phone_e164 text,
  UNIQUE (tenant_id, source_id)
);
CREATE INDEX presence_identity_conflicts_phone ON app.presence_identity_conflicts(tenant_id, phone_e164);
CREATE INDEX presence_identity_conflicts_kept ON app.presence_identity_conflicts(tenant_id, kept_person_ref);

CREATE TABLE app.presence_admission_exceptions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_id text,
  person_id uuid,
  reason text NOT NULL CHECK (reason IN (
    'email_conflict', 'unknown_price', 'photo_rejected', 'provision_failed', 'id_mismatch',
    'consent_missing', 'unknown_person', 'ambiguous_match', 'tier_mismatch', 'not_member', 'luma_sync_failed'
  )),
  opened_at timestamptz NOT NULL,
  resolved_at timestamptz,
  owner text,
  stripe_event_id text,
  stripe_customer_id text,
  UNIQUE (tenant_id, source_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_admission_exceptions_person ON app.presence_admission_exceptions(tenant_id, person_id, reason, resolved_at);
CREATE INDEX presence_admission_exceptions_resolved ON app.presence_admission_exceptions(tenant_id, resolved_at, opened_at);
CREATE INDEX presence_admission_exceptions_stripe_event ON app.presence_admission_exceptions(tenant_id, stripe_event_id);
CREATE INDEX presence_admission_exceptions_stripe_customer
  ON app.presence_admission_exceptions(tenant_id, stripe_customer_id, reason, resolved_at);

CREATE TABLE app.presence_admission_stripe_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  event_id text NOT NULL,
  person_ref text,
  price_id text,
  received_at timestamptz NOT NULL,
  UNIQUE (tenant_id, event_id)
);
CREATE INDEX presence_admission_stripe_events_person ON app.presence_admission_stripe_events(tenant_id, person_ref, received_at);

-- Onboarding tokens are stored as digests; both invite tables stay migrator-only.
CREATE TABLE app.presence_onboarding_invites (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  token_hash text CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz,
  created_at timestamptz NOT NULL,
  used_at timestamptz,
  email_due boolean NOT NULL,
  email_sent_at timestamptz,
  email_skipped text CHECK (email_skipped = 'no-address'),
  send_lease_until timestamptz,
  UNIQUE (tenant_id, id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_onboarding_invites_person ON app.presence_onboarding_invites(tenant_id, person_id);
CREATE INDEX presence_onboarding_invites_token ON app.presence_onboarding_invites(tenant_id, token_hash);
CREATE INDEX presence_onboarding_invites_email_due ON app.presence_onboarding_invites(tenant_id, email_due, email_sent_at);

CREATE TABLE app.presence_onboarding_replacement_invites (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_invite_id uuid NOT NULL,
  source_token_hash text NOT NULL CHECK (source_token_hash ~ '^[a-f0-9]{64}$'),
  token_hash text NOT NULL CHECK (token_hash ~ '^[a-f0-9]{64}$'),
  expires_at timestamptz NOT NULL,
  used_at timestamptz,
  FOREIGN KEY (tenant_id, source_invite_id) REFERENCES app.presence_onboarding_invites(tenant_id, id)
);
CREATE INDEX presence_onboarding_replacement_invites_source
  ON app.presence_onboarding_replacement_invites(tenant_id, source_invite_id);
CREATE INDEX presence_onboarding_replacement_invites_token
  ON app.presence_onboarding_replacement_invites(tenant_id, token_hash);

CREATE TABLE app.presence_membership_reminders (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  kind text NOT NULL CHECK (kind IN ('d7', 'd1')),
  term_ends_at timestamptz,
  sent_at timestamptz,
  lease_until timestamptz,
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_membership_reminders_person_kind ON app.presence_membership_reminders(tenant_id, person_id, kind);

CREATE TABLE app.presence_luma_grants (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  tier text NOT NULL CHECK (tier IN ('nomadic', 'residence', 'fellow')),
  status text NOT NULL CHECK (status IN ('pending', 'granted', 'rejected', 'revoked')),
  luma_membership_id text,
  http_status integer,
  attempts integer NOT NULL CHECK (attempts >= 0),
  updated_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_luma_grants_person ON app.presence_luma_grants(tenant_id, person_id);
CREATE INDEX presence_luma_grants_status ON app.presence_luma_grants(tenant_id, status, updated_at);

CREATE TABLE app.presence_luma_revokes (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  status text NOT NULL CHECK (status IN ('pending', 'declined', 'failed')),
  attempts integer NOT NULL CHECK (attempts >= 0),
  http_status integer,
  last_error text,
  next_attempt_at timestamptz,
  updated_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_luma_revokes_person ON app.presence_luma_revokes(tenant_id, person_id);
CREATE INDEX presence_luma_revokes_status ON app.presence_luma_revokes(tenant_id, status, next_attempt_at);

CREATE TABLE app.presence_leads (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_uuid text,
  email text NOT NULL,
  name text,
  avatar_url text,
  tags text[] NOT NULL,
  luma_user_id text,
  luma_contact_id text,
  phone_e164 text,
  linkedin_url text,
  event_approved_count integer NOT NULL CHECK (event_approved_count >= 0),
  event_checked_in_count integer NOT NULL CHECK (event_checked_in_count >= 0),
  source text NOT NULL CHECK (source IN ('luma_import', 'membership_form')),
  person_id uuid,
  first_seen_at timestamptz,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id, source_uuid),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_leads_email ON app.presence_leads(tenant_id, lower(email));
CREATE INDEX presence_leads_luma_user ON app.presence_leads(tenant_id, luma_user_id);
CREATE INDEX presence_leads_source ON app.presence_leads(tenant_id, source);
CREATE INDEX presence_leads_person ON app.presence_leads(tenant_id, person_id);

CREATE TABLE app.presence_face_clock_ins (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_id text,
  event_uid text NOT NULL,
  person_id uuid,
  facial_id text NOT NULL,
  slug text NOT NULL,
  sp_day date NOT NULL,
  clock_hhmm text NOT NULL CHECK (clock_hhmm ~ '^([01][0-9]|2[0-3]):[0-5][0-9]$'),
  status text NOT NULL CHECK (status IN ('pending', 'ok', 'duplicate', 'failed_auth', 'failed_request')),
  hub_status integer,
  attempts integer NOT NULL CHECK (attempts >= 0),
  last_error text CHECK (last_error IN ('unconfigured', 'hub_401', 'hub_403', 'hub_422', 'hub_429', 'hub_5xx', 'network')),
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  UNIQUE (tenant_id, source_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_face_clock_ins_event ON app.presence_face_clock_ins(tenant_id, event_uid);
CREATE INDEX presence_face_clock_ins_slug_day ON app.presence_face_clock_ins(tenant_id, slug, sp_day);
CREATE INDEX presence_face_clock_ins_person ON app.presence_face_clock_ins(tenant_id, person_id);
CREATE INDEX presence_face_clock_ins_status ON app.presence_face_clock_ins(tenant_id, status, updated_at);

-- Legacy hashes are an import archive, never queried for authentication.
CREATE TABLE app.presence_member_credentials (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  login_email text NOT NULL,
  password_hash text NOT NULL,
  created_at timestamptz NOT NULL,
  updated_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_member_credentials_person ON app.presence_member_credentials(tenant_id, person_id);
CREATE INDEX presence_member_credentials_email ON app.presence_member_credentials(tenant_id, lower(login_email));

-- Photo bytes belong in OBJECT_BUCKET, not PostgreSQL.
CREATE TABLE app.presence_person_photos (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  object_key text NOT NULL CHECK (object_key <> ''),
  mime text NOT NULL,
  updated_at timestamptz NOT NULL,
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_person_photos_person ON app.presence_person_photos(tenant_id, person_id);

CREATE TABLE app.presence_rate_limits (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  scope text NOT NULL CHECK (scope IN ('visita_lookup', 'visita_checkin', 'visita_suggest', 'haus_ingress', 'dashboard_login')),
  source_id text,
  ip text NOT NULL,
  email text,
  ok boolean,
  at timestamptz NOT NULL,
  UNIQUE (tenant_id, source_id)
);
CREATE INDEX presence_rate_limits_ip ON app.presence_rate_limits(tenant_id, scope, ip, at);
CREATE INDEX presence_rate_limits_email ON app.presence_rate_limits(tenant_id, scope, email, at);
CREATE INDEX presence_rate_limits_at ON app.presence_rate_limits(tenant_id, at);

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'presence_admin_audits', 'presence_admission_audits', 'presence_identity_conflicts',
    'presence_admission_exceptions', 'presence_admission_stripe_events', 'presence_onboarding_invites',
    'presence_onboarding_replacement_invites', 'presence_membership_reminders', 'presence_luma_grants',
    'presence_luma_revokes', 'presence_leads', 'presence_face_clock_ins', 'presence_member_credentials',
    'presence_person_photos', 'presence_rate_limits'
  ] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY presence_migrator ON app.%I TO fv_founder_village_app_migrator USING (true)', relation);
  END LOOP;

  FOREACH relation IN ARRAY ARRAY[
    'presence_admin_audits', 'presence_admission_audits', 'presence_identity_conflicts', 'presence_admission_exceptions',
    'presence_membership_reminders', 'presence_luma_grants', 'presence_luma_revokes', 'presence_leads',
    'presence_face_clock_ins', 'presence_person_photos'
  ] LOOP
    EXECUTE format('CREATE POLICY presence_admin_read ON app.%I FOR SELECT TO fv_founder_village_app_api
      USING (app.is_member_platform_admin(tenant_id))', relation);
    EXECUTE format('GRANT SELECT ON app.%I TO fv_founder_village_app_api', relation);
  END LOOP;
END
$$;
