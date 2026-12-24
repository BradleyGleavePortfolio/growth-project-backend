-- Down for 20270502013100_coach_thread_done (NEEDS-ANSWER-BE). Forgets every Done: a client marked done and not
-- answered is on the coach's Needs you list again. Mute and pin on the same rows stay.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "CoachThreadState" DROP COLUMN IF EXISTS "done_up_to";

COMMIT;
