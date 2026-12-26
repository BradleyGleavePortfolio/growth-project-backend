-- 20270502014800_exercise_clips_bucket (CLIPS-HOME-BE): the private storage bucket exercise-clips, where
-- the bought clips of our exercise list go (docs/exercise-clips.md). Until now a person had to make it.
-- Reverse: down.sql. After the pattern of 20270502013700_coach_media_bucket.
--
--   * The bucket is made private: the licence of the clips forbids open addresses of the files. One made
--     by hand stays: its files, its size limit and its list of types are kept, and only a public one is
--     set to private. A second run writes nothing to it.
--   * No size limit and no list of types of ours: only the owner puts files in, by hand.
--   * The RESTRICTIVE fence of coach-media: no role that is subject to row security lists, reads or
--     writes a file here, whatever other policy exists. The server keeps its list and its signed links:
--     it asks for both with the service_role key, and the storage server opens a signed link as the
--     service role.
--
-- A database without a storage schema (CI, local) is left as it is. No public-schema object changes.

SET lock_timeout = '5s';

DO $exercise_clips_bucket$
BEGIN
  IF to_regclass('storage.buckets') IS NULL THEN
    RAISE NOTICE 'exercise-clips bucket: storage.buckets not present (not a Supabase database); nothing to do.';
    RETURN;
  END IF;
  IF to_regclass('storage.objects') IS NULL THEN
    RAISE EXCEPTION 'exercise-clips bucket: storage.buckets exists but storage.objects does not; refusing to create an unfenced bucket.';
  END IF;

  INSERT INTO storage.buckets AS b (id, name, public)
  VALUES ('exercise-clips', 'exercise-clips', false)
  ON CONFLICT (id) DO UPDATE SET public = false WHERE b.public IS DISTINCT FROM false;

  DROP POLICY IF EXISTS exercise_clips_api_roles_fence ON storage.objects;
  CREATE POLICY exercise_clips_api_roles_fence ON storage.objects
    AS RESTRICTIVE
    FOR ALL
    TO PUBLIC
    USING (bucket_id IS DISTINCT FROM 'exercise-clips')
    WITH CHECK (bucket_id IS DISTINCT FROM 'exercise-clips');
END
$exercise_clips_bucket$;

RESET lock_timeout;
