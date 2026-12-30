-- Down for 20270502015800_full_name_choice. Every answer is gone: all clients are shown by their first names again.
-- Deploy the server without NAMES-OPT-IN's switch first.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "User" DROP COLUMN IF EXISTS "full_name_coach_id", DROP COLUMN IF EXISTS "full_name_shown";

COMMIT;
