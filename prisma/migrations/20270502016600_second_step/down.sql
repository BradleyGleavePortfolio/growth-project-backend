-- Down for 20270502016600_second_step (TWO-STEP-BE). The steps people added stay at the sign-in service; nobody is asked.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "User" DROP COLUMN IF EXISTS "second_step_on";

COMMIT;
