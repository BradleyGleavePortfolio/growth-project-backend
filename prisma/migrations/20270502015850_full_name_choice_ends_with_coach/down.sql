-- Down for 20270502015850_full_name_choice_ends_with_coach (NAMES-SMALL-BE). Drops the trigger and its function. The
-- answers stay as they are; one given for an earlier coach still does not count (fullNamesFor).

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS "User_full_name_choice_ends_with_coach" ON "User";
DROP FUNCTION IF EXISTS app.full_name_choice_ends_with_coach();

COMMIT;
