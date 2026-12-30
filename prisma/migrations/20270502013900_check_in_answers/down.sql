-- Reverse of 20270502013900_check_in_answers: drops the column it adds. Every check-in and every other column
-- stays; what clients answered to a coach's own questions is lost.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "CheckIn"
  DROP COLUMN IF EXISTS "answers";

COMMIT;
