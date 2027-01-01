-- Down for 20270502016200_coach_client_notes (CALL-PAGE). Drops the table (its policies go with it). Irreversible for
-- data: every private note of a coach is deleted; nothing else is touched.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TABLE IF EXISTS "CoachClientNote";

COMMIT;
