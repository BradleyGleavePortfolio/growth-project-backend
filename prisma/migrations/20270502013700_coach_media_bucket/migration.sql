-- 20270502013700_coach_media_bucket (MEDIA-TRUE-BE): the private storage bucket coach-media, where
-- every PDF of a coach's library and every classroom file goes. No migration and no code made it.
-- Reverse: down.sql.
--
--   * The bucket is made private. One made by hand stays: its files, its size limit and its list of
--     types are kept, and only a public one is set to private. A second run writes nothing to it.
--   * No size limit and no list of types of ours: classroom posts put videos of up to 500 MB here.
--   * The RESTRICTIVE fence of voice-notes (20270502001600) and community-images (20270502009200): no
--     role that is subject to row security reads or writes a file here, whatever other policy exists.
--     Signed links keep working: the server asks for them with the service_role key, and the storage
--     server opens both kinds as the service role (supabase/storage 0667b3c2,
--     src/http/routes/object/index.ts: getSignedObject and uploadSignedObject under dbSuperUser).
--
-- A database without a storage schema (CI, local) is left as it is. No public-schema object changes.

SET lock_timeout = '5s';

DO $coach_media_bucket$
BEGIN
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE NOTICE 'coach-media bucket: storage.buckets not present (not a Supabase database); nothing to do.';
    RETURN;
  END IF;
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE EXCEPTION 'coach-media bucket: storage.buckets exists but storage.objects does not; refusing to create an unfenced bucket.';
  END IF;

  INSERT INTO storage.buckets AS b (id, name, public)
  VALUES ('coach-media', 'coach-media', false)
  ON CONFLICT (id) DO UPDATE SET public = false WHERE b.public IS DISTINCT FROM false;

  DROP POLICY IF EXISTS coach_media_api_roles_fence ON storage.objects;
  CREATE POLICY coach_media_api_roles_fence ON storage.objects
    AS RESTRICTIVE
    FOR ALL
    TO PUBLIC
    USING (bucket_id IS DISTINCT FROM 'coach-media')
    WITH CHECK (bucket_id IS DISTINCT FROM 'coach-media');
END
$coach_media_bucket$;

RESET lock_timeout;
