ALTER TABLE app.presence_onboarding_invites ADD COLUMN revoked_at timestamptz;

CREATE OR REPLACE FUNCTION app.invalidate_operations_invites(t uuid,p uuid) RETURNS void
LANGUAGE plpgsql SECURITY DEFINER SET search_path=pg_catalog,app AS $$
BEGIN
  IF NOT app.is_member_platform_admin(t) THEN
    RAISE insufficient_privilege;
  END IF;
  UPDATE app.presence_onboarding_invites
    SET revoked_at=now(), used_at=coalesce(used_at,now()), email_due=false
    WHERE tenant_id=t AND person_id=p AND revoked_at IS NULL;
END
$$;
