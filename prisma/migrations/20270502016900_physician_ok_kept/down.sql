-- Down for 20270502016900_physician_ok_kept. The days on which clients said it are gone; their apps ask again.
-- Deploy the server without it first.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ClientOnboardingIntake" DROP COLUMN IF EXISTS "physician_ok_at";

COMMIT;
