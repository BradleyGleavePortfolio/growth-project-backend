-- Down for 20270502015500_leaderboard_off_with_new_coach
-- (LEADERBOARD-PRIVATE-BE). Drops the trigger, its function and the three
-- columns. Rows keep the switch as it stands; a block made from the board stands
-- and is listed like one made by the user id.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS "User_leaderboard_off_with_new_coach" ON "User";
DROP FUNCTION IF EXISTS app.leaderboard_off_with_new_coach();

ALTER TABLE "User" DROP COLUMN IF EXISTS "leaderboard_name_kept";
ALTER TABLE "UserBlock" DROP COLUMN IF EXISTS "board_name", DROP COLUMN IF EXISTS "board_key";

COMMIT;
