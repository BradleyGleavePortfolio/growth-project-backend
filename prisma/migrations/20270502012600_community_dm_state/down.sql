-- Down for 20270502012600_community_dm_state (DM-PARITY-READ-BE). Drops the DM read lines: every DM's unread count
-- starts again from all of the other person's messages.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "community_dm_state";
DROP FUNCTION IF EXISTS app.community_dm_key_unblocked(text);

COMMIT;
