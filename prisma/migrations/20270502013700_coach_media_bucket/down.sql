-- Down for 20270502013700_coach_media_bucket: takes the fence away. The bucket stays, private, with its
-- files and limits: the server before this change puts its files into the same bucket, and it may have
-- been made by hand.

SET lock_timeout = '5s';

DO $coach_media_bucket_down$
BEGIN
  IF to_regclass('storage.objects') IS NOT NULL THEN
    DROP POLICY IF EXISTS coach_media_api_roles_fence ON storage.objects;
  END IF;
END
$coach_media_bucket_down$;

RESET lock_timeout;
