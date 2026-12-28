-- Down for 20270502015500_leaderboard_off_with_new_coach
-- (LEADERBOARD-PRIVATE-BE). Drops the trigger and its function. Rows keep the
-- switch as it stands.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS "User_leaderboard_off_with_new_coach" ON "User";
DROP FUNCTION IF EXISTS app.leaderboard_off_with_new_coach();

COMMIT;
