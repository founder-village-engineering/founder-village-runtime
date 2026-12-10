ALTER TABLE app.platform_import_ids
  DROP CONSTRAINT platform_import_ids_source_table_check,
  ADD CHECK (source_table = '_storage' OR source_table ~ '^[A-Za-z][A-Za-z0-9_]{0,63}$');

-- Convex Auth allows phone-only/anonymous users. Never fabricate an email or
-- an actor for an imported member; the directory still joins on a real actor.
ALTER TABLE app.members ALTER COLUMN email DROP NOT NULL,
  ADD CHECK (actor IS NULL OR email IS NOT NULL);
ALTER TABLE app.member_profiles ALTER COLUMN actor DROP NOT NULL;
ALTER TABLE app.member_platform_details ADD COLUMN profile_image_url text, ADD COLUMN stripe_customer_id text;
ALTER TABLE app.member_access_requests ADD COLUMN profile_image_url text;
ALTER TABLE app.company_platform_details ALTER COLUMN stripe_customer_id DROP NOT NULL;
