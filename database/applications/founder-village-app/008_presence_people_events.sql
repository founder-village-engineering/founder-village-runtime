-- R-03: Presence people, e-mail aliases, facial IDs, events (official
-- occupancy source), registered guests, Home Assistant ingress and door sync.
-- Convex millisecond timestamps become timestamptz; Convex IDs are rewritten
-- through app.platform_import_ids. Only the migrator writes; the API reads as
-- a member platform admin (people also self-read through member_id).
CREATE TABLE app.presence_people (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  member_id uuid,
  source_uuid text,
  name text NOT NULL,
  name_key text,
  full_name text,
  external_id text,
  kind text NOT NULL CHECK (kind IN ('member', 'staff', 'guest', 'unknown')),
  active boolean NOT NULL,
  email text,
  phone text,
  phone_e164 text,
  company text,
  notes text,
  linkedin_url text,
  bio text,
  facial_id text,
  photo_url text,
  photo_version integer,
  welcome_sent_at timestamptz,
  admission_status text CHECK (admission_status IN (
    'pending_payment', 'pending_photo', 'photo_review', 'door_enrollment_pending',
    'id_sync_pending', 'access_active', 'access_expired'
  )),
  payment_eligible boolean,
  tier text CHECK (tier IN ('nomadic', 'residence', 'fellow', 'other')),
  stripe_customer_id text,
  stripe_subscription_id text,
  stripe_price_id text,
  stripe_event_id text,
  registration_origin text,
  consent_at timestamptz,
  consent_version text,
  terms_version text,
  terms_signed_at timestamptz,
  terms_signed_name text,
  onboarding_step text CHECK (onboarding_step IN (
    'profile', 'terms', 'consent', 'photo', 'wifi', 'account', 'done'
  )),
  selfie_object_key text,
  selfie_uploaded_at timestamptz,
  photo_review_at timestamptz,
  photo_received_email_at timestamptz,
  door_confirmed_at timestamptz,
  door_device_id text,
  door_revision integer NOT NULL DEFAULT 0 CHECK (door_revision >= 0),
  door_synced_revision integer CHECK (door_synced_revision >= 0),
  membership_starts_at timestamptz,
  membership_ends_at timestamptz,
  membership_source text CHECK (membership_source IN ('stripe', 'asaas', 'manual', 'fellow_core')),
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, source_uuid),
  FOREIGN KEY (tenant_id, member_id) REFERENCES app.members(tenant_id, id)
);
CREATE INDEX presence_people_member ON app.presence_people(tenant_id, member_id) WHERE member_id IS NOT NULL;
CREATE INDEX presence_people_name_key ON app.presence_people(tenant_id, name_key);
CREATE INDEX presence_people_name ON app.presence_people(tenant_id, lower(name), id);
CREATE INDEX presence_people_external ON app.presence_people(tenant_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX presence_people_facial ON app.presence_people(tenant_id, facial_id) WHERE facial_id IS NOT NULL;
CREATE INDEX presence_people_email ON app.presence_people(tenant_id, lower(email)) WHERE email IS NOT NULL;
CREATE INDEX presence_people_phone ON app.presence_people(tenant_id, phone_e164) WHERE phone_e164 IS NOT NULL;
CREATE INDEX presence_people_stripe_customer ON app.presence_people(tenant_id, stripe_customer_id)
  WHERE stripe_customer_id IS NOT NULL;
CREATE INDEX presence_people_kind_active ON app.presence_people(tenant_id, kind, active);
CREATE INDEX presence_people_membership_end ON app.presence_people(tenant_id, kind, membership_ends_at);
CREATE INDEX presence_people_admission ON app.presence_people(tenant_id, admission_status, updated_at);
CREATE INDEX presence_people_updated ON app.presence_people(tenant_id, updated_at);

-- Aliases are lookup keys, not unique claims: Presence detects ambiguous
-- e-mails and facial IDs in application code instead of rejecting them.
CREATE TABLE app.presence_person_emails (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  email text NOT NULL,
  source text NOT NULL CHECK (source IN ('migration', 'checkin', 'admin')),
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_person_emails_email ON app.presence_person_emails(tenant_id, lower(email));
CREATE INDEX presence_person_emails_person ON app.presence_person_emails(tenant_id, person_id);

CREATE TABLE app.presence_person_facial_ids (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  facial_id text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_person_facial_ids_facial ON app.presence_person_facial_ids(tenant_id, facial_id);
CREATE INDEX presence_person_facial_ids_person ON app.presence_person_facial_ids(tenant_id, person_id);

-- Official occupancy source: the latest in/out per person and area, ordered
-- by (at, seq), decides who is inside.
CREATE TABLE app.presence_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_event_id text,
  seq bigint NOT NULL CHECK (seq > 0),
  external_id text,
  person_id uuid NOT NULL,
  area text NOT NULL CHECK (length(area) BETWEEN 1 AND 64),
  type text NOT NULL CHECK (length(type) BETWEEN 1 AND 64),
  at timestamptz NOT NULL,
  source text,
  direction text,
  device text,
  meta jsonb,
  reason text CHECK (reason IN ('day_pass', 'event', 'member_guest', 'other')),
  reason_detail text,
  host_person_id uuid,
  host_member_name text,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, id),
  UNIQUE (tenant_id, seq),
  UNIQUE (tenant_id, source_event_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id),
  FOREIGN KEY (tenant_id, host_person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_events_external ON app.presence_events(tenant_id, external_id) WHERE external_id IS NOT NULL;
CREATE INDEX presence_events_person_area ON app.presence_events(tenant_id, person_id, area, at, seq);
CREATE INDEX presence_events_person_at ON app.presence_events(tenant_id, person_id, at);
CREATE INDEX presence_events_at ON app.presence_events(tenant_id, at, seq);
CREATE INDEX presence_events_area_type ON app.presence_events(tenant_id, area, type, at);
CREATE INDEX presence_events_host ON app.presence_events(tenant_id, host_person_id, at)
  WHERE host_person_id IS NOT NULL;

CREATE TABLE app.presence_registered_guests (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_uuid text,
  person_id uuid NOT NULL,
  first_name text NOT NULL,
  last_name text NOT NULL,
  email text NOT NULL,
  whatsapp text,
  reason text NOT NULL CHECK (reason IN ('day_pass', 'event', 'member_guest', 'other')),
  member_name text,
  other_text text,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, source_uuid),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_registered_guests_email ON app.presence_registered_guests(tenant_id, lower(email));
CREATE INDEX presence_registered_guests_person ON app.presence_registered_guests(tenant_id, person_id);

-- Home Assistant / iDFace door grants. request_id is not unique: replays are
-- kept with skip_reason = 'request_id'.
CREATE TABLE app.presence_haus_access_events (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  source_id text,
  event_uid text NOT NULL,
  occurred_at timestamptz NOT NULL,
  source text NOT NULL CHECK (source IN ('idface', 'app')),
  decision text NOT NULL CHECK (decision = 'granted'),
  door_opened boolean NOT NULL,
  person_type text NOT NULL CHECK (person_type IN ('member', 'guest')),
  person_ref text NOT NULL,
  facial_id text,
  person_name text NOT NULL,
  credential text NOT NULL CHECK (credential IN ('face', 'qrcode', 'app')),
  luma_event_id text,
  action text NOT NULL CHECK (action IN ('entry', 'checkin')),
  device_id text,
  request_id text,
  test boolean NOT NULL,
  person_id uuid,
  presence_event_id uuid,
  skip_reason text CHECK (skip_reason IN ('open_visit', 'request_id', 'test', 'ineligible')),
  raw jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  UNIQUE (tenant_id, event_uid),
  UNIQUE (tenant_id, source_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id),
  FOREIGN KEY (tenant_id, presence_event_id) REFERENCES app.presence_events(tenant_id, id)
);
CREATE INDEX presence_haus_access_request ON app.presence_haus_access_events(tenant_id, request_id)
  WHERE request_id IS NOT NULL;
CREATE INDEX presence_haus_access_person ON app.presence_haus_access_events(tenant_id, person_id, occurred_at);
CREATE INDEX presence_haus_access_event ON app.presence_haus_access_events(tenant_id, presence_event_id)
  WHERE presence_event_id IS NOT NULL;
CREATE INDEX presence_haus_access_occurred ON app.presence_haus_access_events(tenant_id, occurred_at);

-- Door roster sync replay protection: operator-only, never exposed to the API.
CREATE TABLE app.presence_door_sync_nonces (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  nonce text NOT NULL CHECK (length(nonce) BETWEEN 1 AND 256),
  seen_at timestamptz NOT NULL,
  UNIQUE (tenant_id, nonce)
);
CREATE INDEX presence_door_sync_nonces_seen ON app.presence_door_sync_nonces(tenant_id, seen_at);

CREATE TABLE app.presence_door_sync_receipts (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  sync_id text NOT NULL CHECK (length(sync_id) BETWEEN 1 AND 256),
  body_sha256 text NOT NULL CHECK (body_sha256 ~ '^[a-f0-9]{64}$'),
  response jsonb NOT NULL,
  received_at timestamptz NOT NULL,
  UNIQUE (tenant_id, sync_id)
);

CREATE TABLE app.presence_door_sync_exceptions (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL REFERENCES app.tenants(id),
  source_id text,
  reason text NOT NULL CHECK (reason IN (
    'unknown_door_user', 'facial_id_conflict', 'ambiguous_email', 'facial_id_taken', 'not_ready'
  )),
  door_user_id text NOT NULL,
  person_id uuid,
  sync_id text NOT NULL,
  seen_at timestamptz NOT NULL,
  UNIQUE (tenant_id, source_id),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_door_sync_exceptions_user ON app.presence_door_sync_exceptions(tenant_id, door_user_id, reason);
CREATE INDEX presence_door_sync_exceptions_person ON app.presence_door_sync_exceptions(tenant_id, person_id)
  WHERE person_id IS NOT NULL;

CREATE TABLE app.presence_door_access_jobs (
  id uuid PRIMARY KEY,
  tenant_id uuid NOT NULL,
  person_id uuid NOT NULL,
  change text NOT NULL CHECK (change IN ('removed', 'restored')),
  status text NOT NULL CHECK (status IN ('pending', 'done')),
  facial_id text NOT NULL,
  updated_at timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (tenant_id, person_id) REFERENCES app.presence_people(tenant_id, id)
);
CREATE INDEX presence_door_access_jobs_person ON app.presence_door_access_jobs(tenant_id, person_id);
CREATE INDEX presence_door_access_jobs_status ON app.presence_door_access_jobs(tenant_id, status, updated_at);

DO $$
DECLARE
  relation text;
BEGIN
  FOREACH relation IN ARRAY ARRAY[
    'presence_people', 'presence_person_emails', 'presence_person_facial_ids', 'presence_events',
    'presence_registered_guests', 'presence_haus_access_events', 'presence_door_sync_nonces',
    'presence_door_sync_receipts', 'presence_door_sync_exceptions', 'presence_door_access_jobs'
  ] LOOP
    EXECUTE format('ALTER TABLE app.%I ENABLE ROW LEVEL SECURITY', relation);
    EXECUTE format('ALTER TABLE app.%I FORCE ROW LEVEL SECURITY', relation);
    EXECUTE format('CREATE POLICY presence_migrator ON app.%I TO fv_founder_village_app_migrator USING (true)', relation);
  END LOOP;

  FOREACH relation IN ARRAY ARRAY[
    'presence_people', 'presence_person_emails', 'presence_person_facial_ids', 'presence_events',
    'presence_registered_guests', 'presence_haus_access_events', 'presence_door_sync_exceptions',
    'presence_door_access_jobs'
  ] LOOP
    EXECUTE format('CREATE POLICY presence_admin_read ON app.%I FOR SELECT TO fv_founder_village_app_api
      USING (app.is_member_platform_admin(tenant_id))', relation);
    EXECUTE format('GRANT SELECT ON app.%I TO fv_founder_village_app_api', relation);
  END LOOP;
END
$$;

CREATE POLICY presence_self_read ON app.presence_people FOR SELECT TO fv_founder_village_app_api
  USING (member_id = app.current_member_id(tenant_id));
