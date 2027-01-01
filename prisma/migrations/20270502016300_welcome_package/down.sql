-- Down for 20270502016300_welcome_package. Every coach's choice is gone; who joined keeps what they were given.
-- Deploy the server without START-SELF-BE first.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP INDEX IF EXISTS "CoachPackage_one_welcome_per_coach";
ALTER TABLE "CoachPackage" DROP COLUMN IF EXISTS "welcome";

COMMIT;
