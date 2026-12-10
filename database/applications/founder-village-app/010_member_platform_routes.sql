-- The API can mutate platform records only in the actor's tenant.
DO $$
DECLARE
  relation text;
  operation text;
BEGIN
  FOR relation, operation IN SELECT * FROM (VALUES
    ('member_access_requests', 'UPDATE'), ('member_invites', 'INSERT'),
    ('member_invites', 'UPDATE'), ('member_access_audits', 'INSERT'),
    ('member_balance_audits', 'INSERT'), ('member_since_audits', 'INSERT'),
    ('member_platform_details', 'INSERT'), ('member_platform_details', 'UPDATE'),
    ('member_applications', 'UPDATE'), ('member_calendar', 'INSERT'),
    ('member_bounties', 'INSERT'), ('member_bounties', 'UPDATE')
  ) AS permissions(relation, operation) LOOP
    EXECUTE format('GRANT %s ON app.%I TO fv_founder_village_app_api', operation, relation);
    EXECUTE format('CREATE POLICY platform_admin_%s ON app.%I FOR %s TO fv_founder_village_app_api %s
      WITH CHECK (app.is_member_platform_admin(tenant_id))',
      lower(operation), relation, operation, CASE WHEN operation = 'UPDATE'
        THEN 'USING (app.is_member_platform_admin(tenant_id))' ELSE '' END);
  END LOOP;
END
$$;

ALTER TABLE app.member_bounties ADD COLUMN created_at timestamptz NOT NULL DEFAULT now();
ALTER TABLE app.member_kyc_checks ADD COLUMN provider_session_url text;

CREATE POLICY platform_members_admin_read ON app.members FOR SELECT TO fv_founder_village_app_api
  USING (app.is_member_platform_admin(tenant_id));

-- A pending applicant need not have a general runtime tenant membership.
CREATE FUNCTION app.member_platform_access(t uuid) RETURNS jsonb
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = pg_catalog, app AS $$
  SELECT jsonb_build_object(
    'memberId', m.id, 'email', m.email, 'displayName', m.full_name,
    'status', CASE WHEN administrator THEN 'approved' ELSE coalesce(r.status, a.status, 'pending') END,
    'role', CASE WHEN administrator THEN 'admin'
       WHEN coalesce(r.status, a.status) = 'approved' AND r.category IS DISTINCT FROM 'visitor' THEN 'member'
       ELSE 'guest' END,
    'allowed', administrator OR coalesce(r.status, a.status, 'unrequested') IN ('pending','approved'),
    'kyc', jsonb_build_object(
      'required', true, 'status', coalesce(k.status, 'required'),
      'verifiedAt', extract(epoch FROM k.verified_at) * 1000,
      'lastCheckedAt', extract(epoch FROM k.last_checked_at) * 1000
    )
  )
  FROM app.members m
  LEFT JOIN app.member_access a ON (a.tenant_id, a.member_id) = (m.tenant_id, m.id)
  LEFT JOIN LATERAL (
    SELECT status, category FROM app.member_access_requests
    WHERE (tenant_id, member_id) = (m.tenant_id, m.id)
    ORDER BY updated_at DESC, id DESC LIMIT 1
  ) r ON true
  LEFT JOIN LATERAL (
    SELECT status, verified_at, last_checked_at FROM app.member_kyc_checks
    WHERE (tenant_id, member_id) = (m.tenant_id, m.id)
    ORDER BY required_at DESC, id DESC LIMIT 1
  ) k ON true
  CROSS JOIN LATERAL (SELECT app.is_member_platform_admin(t) AS administrator) auth
  WHERE m.tenant_id = t AND t::text = current_setting('fv.tenant', true)
    AND m.actor = current_setting('fv.actor', true) AND m.status = 'active'
$$;
REVOKE ALL ON FUNCTION app.member_platform_access(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.member_platform_access(uuid) TO fv_founder_village_app_api;

GRANT INSERT, UPDATE ON app.member_kyc_checks TO fv_founder_village_app_api;
CREATE POLICY platform_kyc_self ON app.member_kyc_checks TO fv_founder_village_app_api
  USING (member_id::text = app.member_platform_access(tenant_id)->>'memberId')
  WITH CHECK (member_id::text = app.member_platform_access(tenant_id)->>'memberId');

CREATE FUNCTION app.sync_member_platform_kyc(t uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
  INSERT INTO app.member_platform_details(tenant_id, member_id, kyc_status)
  SELECT t, m.id, CASE WHEN c.status = 'verified' THEN 'verified' ELSE 'pending' END
  FROM app.members m CROSS JOIN LATERAL (
    SELECT status FROM app.member_kyc_checks WHERE tenant_id = t AND member_id = m.id
    ORDER BY required_at DESC, id DESC LIMIT 1
  ) c
  WHERE m.tenant_id = t AND t::text = current_setting('fv.tenant', true)
    AND m.actor = current_setting('fv.actor', true) AND m.status = 'active'
  ON CONFLICT (tenant_id, member_id) DO UPDATE SET kyc_status = excluded.kyc_status
$$;
REVOKE ALL ON FUNCTION app.sync_member_platform_kyc(uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sync_member_platform_kyc(uuid) TO fv_founder_village_app_api;

-- Only the authenticated actor is provisioned. Imported records are never
-- linked here: ambiguous or unlinked addresses remain the identity linker's responsibility.
CREATE FUNCTION app.request_member_platform_access(t uuid, verified_email text, display_name text)
RETURNS boolean
LANGUAGE plpgsql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
DECLARE
  v_actor text := nullif(current_setting('fv.actor', true), '');
  member app.members%ROWTYPE;
  invitation app.member_invites%ROWTYPE;
  admin_grant app.member_admin_grants%ROWTYPE;
  request app.member_access_requests%ROWTYPE;
  company uuid;
  roles text[];
  granted boolean;
BEGIN
  IF t::text IS DISTINCT FROM current_setting('fv.tenant', true) OR v_actor IS NULL
    OR verified_email IS NULL OR length(verified_email) NOT BETWEEN 3 AND 320 THEN
    RETURN false;
  END IF;
  PERFORM pg_advisory_xact_lock(hashtextextended('platform-email:' || t || ':' || verified_email, 0));
  SELECT * INTO member FROM app.members WHERE tenant_id = t AND actor = v_actor FOR UPDATE;
  IF EXISTS (SELECT 1 FROM app.members m WHERE m.tenant_id = t AND lower(m.email) = verified_email
             AND m.id IS DISTINCT FROM member.id) THEN
    RETURN false;
  END IF;
  IF member.id IS NULL THEN
    INSERT INTO app.members(id, tenant_id, actor, full_name, email)
    VALUES (gen_random_uuid(), t, v_actor, display_name, verified_email) RETURNING * INTO member;
  ELSIF member.status <> 'active' OR lower(member.email) <> verified_email THEN
    RETURN false;
  END IF;
  SELECT * INTO invitation FROM app.member_invites
    WHERE tenant_id = t AND lower(email) = verified_email AND status = 'active'
    ORDER BY updated_at DESC, id DESC LIMIT 1 FOR UPDATE;
  roles := CASE WHEN invitation.id IS NULL THEN ARRAY[]::text[]
    ELSE coalesce(nullif(invitation.roles, ARRAY[]::text[]), ARRAY['founder_in_residence']) END;
  SELECT * INTO admin_grant FROM app.member_admin_grants
    WHERE tenant_id = t AND lower(email) = verified_email AND status = 'active'
    ORDER BY updated_at DESC, id DESC LIMIT 1 FOR UPDATE;
  IF admin_grant.id IS NOT NULL THEN
    roles := array_append(roles, 'admin');
  END IF;
  SELECT * INTO request FROM app.member_access_requests
    WHERE tenant_id = t AND member_id = member.id ORDER BY updated_at DESC, id DESC LIMIT 1 FOR UPDATE;
  granted := roles && ARRAY['founder_in_residence', 'visitor'];
  IF request.id IS NULL THEN
    INSERT INTO app.member_access_requests(id, tenant_id, member_id, email, display_name, category, status)
    VALUES (gen_random_uuid(), t, member.id, verified_email, member.full_name, 'founder_in_residence',
      coalesce((SELECT status FROM app.member_access WHERE tenant_id = t AND member_id = member.id), 'pending'))
    RETURNING * INTO request;
  END IF;
  IF 'admin' = ANY(roles) THEN
      SELECT id INTO STRICT company FROM app.companies WHERE tenant_id = t AND slug = 'founder-village';
      INSERT INTO app.company_memberships(id, tenant_id, company_id, member_id, role, status)
      VALUES (gen_random_uuid(), t, company, member.id, 'admin', 'active')
      ON CONFLICT (tenant_id, company_id, member_id) DO UPDATE SET
        role = CASE WHEN app.company_memberships.role = 'owner' THEN 'owner' ELSE 'admin' END,
        status = 'active', updated_at = now();
  END IF;
  IF 'admin' = ANY(roles) OR 'founder_in_residence' = ANY(roles) THEN
    INSERT INTO app.memberships(tenant_id, actor, enabled)
    VALUES (t, v_actor, true) ON CONFLICT (tenant_id, actor) DO UPDATE SET enabled = true;
  END IF;
  IF admin_grant.id IS NOT NULL THEN
    UPDATE app.member_admin_grants SET status = 'claimed', claimed_by = member.id, claimed_at = now(), updated_at = now()
      WHERE id = admin_grant.id;
  END IF;
  IF invitation.id IS NOT NULL THEN
    IF granted THEN
      UPDATE app.member_access_requests SET status = 'approved',
        category = CASE WHEN 'founder_in_residence' = ANY(roles) THEN 'founder_in_residence' ELSE 'visitor' END,
        reviewed_at = now(), reviewed_by = invitation.invited_by, review_note = invitation.invite_note, updated_at = now()
        WHERE id = request.id;
      INSERT INTO app.member_access_audits(id, tenant_id, request_id, actor_member_id, previous_status,
        next_status, note, idempotency_key)
      VALUES (gen_random_uuid(), t, request.id, invitation.invited_by, request.status,
        'approved', invitation.invite_note, 'invite-claim:' || invitation.id);
    END IF;
    UPDATE app.member_invites SET status = 'claimed', claimed_by = member.id, claimed_at = now(), updated_at = now()
      WHERE id = invitation.id;
  END IF;
  RETURN true;
END
$$;
REVOKE ALL ON FUNCTION app.request_member_platform_access(uuid,text,text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.request_member_platform_access(uuid,text,text) TO fv_founder_village_app_api;

CREATE FUNCTION app.sync_member_platform_approval(t uuid, request_id uuid) RETURNS void
LANGUAGE sql SECURITY DEFINER SET search_path = pg_catalog, app AS $$
  INSERT INTO app.memberships(tenant_id, actor, enabled)
  SELECT t, m.actor, r.status = 'approved'
    FROM app.member_access_requests r JOIN app.members m ON (m.tenant_id, m.id) = (r.tenant_id, r.member_id)
    WHERE app.is_member_platform_admin(t) AND r.tenant_id = t AND r.id = request_id
      AND r.id = (SELECT current.id FROM app.member_access_requests current
        WHERE current.tenant_id = t AND current.member_id = m.id
        ORDER BY current.updated_at DESC, current.id DESC LIMIT 1)
      AND m.actor IS NOT NULL AND m.status = 'active' AND r.category = 'founder_in_residence'
      AND r.status IN ('approved', 'revoked')
      AND (r.status = 'approved' OR NOT EXISTS (
        SELECT 1 FROM app.company_memberships cm JOIN app.companies c
          ON (c.tenant_id, c.id) = (cm.tenant_id, cm.company_id)
        WHERE cm.tenant_id = t AND cm.member_id = m.id AND c.slug = 'founder-village'
          AND cm.role IN ('owner','admin') AND cm.status = 'active'
      ))
  ON CONFLICT (tenant_id, actor) DO UPDATE SET enabled = excluded.enabled
$$;
REVOKE ALL ON FUNCTION app.sync_member_platform_approval(uuid,uuid) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.sync_member_platform_approval(uuid,uuid) TO fv_founder_village_app_api;

CREATE POLICY platform_calendar_guest ON app.member_calendar FOR SELECT TO fv_founder_village_app_api
  USING ((app.member_platform_access(tenant_id)->>'allowed')::boolean);
CREATE POLICY platform_bounties_guest ON app.member_bounties FOR SELECT TO fv_founder_village_app_api
  USING (audience = 'guest' AND status = 'published' AND deleted_at IS NULL
    AND (app.member_platform_access(tenant_id)->>'allowed')::boolean);
