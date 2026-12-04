-- Reverse of 20270502011740_community_space_settings, for a confirmed defect only: it drops the RESTRICTIVE policy
-- community_messages_space_replies_on, then app.community_space_takes_replies once no policy uses it, then both
-- columns of community_cohorts. The coaches' Replies in threads choices and the stored default-space marks go with
-- the columns; applying the migration again adds both columns with their defaults and runs its backfill again.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP POLICY IF EXISTS "community_messages_space_replies_on" ON "community_messages";

DROP FUNCTION IF EXISTS app.community_space_takes_replies(uuid);

ALTER TABLE "community_cohorts"
  DROP COLUMN IF EXISTS "replies_enabled",
  DROP COLUMN IF EXISTS "is_default_space";

COMMIT;
