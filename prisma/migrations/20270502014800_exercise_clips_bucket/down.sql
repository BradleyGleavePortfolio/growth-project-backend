-- Down for 20270502014800_exercise_clips_bucket: the bucket and its fence go, and only while the bucket is
-- empty. With a clip in it nothing changes, so that no file is ever left without its fence.
--
-- Supabase refuses a DELETE on storage.buckets unless storage.allow_delete_query is on (supabase/storage
-- 4ee0dc60, migrations/tenant/0055-prevent-direct-deletes.sql: it guards against files left without a
-- row). An empty bucket has none, so it is on here, for this one transaction.

SET lock_timeout = '5s';

DO $exercise_clips_bucket_down$
BEGIN
  IF to_regclass('storage.buckets') IS NULL OR to_regclass('storage.objects') IS NULL THEN
    RETURN;
  END IF;
  IF EXISTS (SELECT 1 FROM storage.objects WHERE bucket_id = 'exercise-clips') THEN
    RAISE EXCEPTION 'exercise-clips bucket still holds clips; refusing to drop it. Fix: remove them in Supabase under Storage, then run down.sql again.';
  END IF;
  PERFORM set_config('storage.allow_delete_query', 'true', true);
  DELETE FROM storage.buckets WHERE id = 'exercise-clips';
  DROP POLICY IF EXISTS exercise_clips_api_roles_fence ON storage.objects;
END
$exercise_clips_bucket_down$;

RESET lock_timeout;
