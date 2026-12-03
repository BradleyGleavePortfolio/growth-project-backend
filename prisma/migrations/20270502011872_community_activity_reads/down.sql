-- Down for 20270502011771_community_activity_reads (COMMUNITY-ACTIVITY-BE). Drops the Activity read markers:
-- every Activity row then reads as unread until the person marks all as read again (their space read lines stay).

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "community_activity_reads";
DROP FUNCTION IF EXISTS app.community_activity_open(uuid, text);

COMMIT;
