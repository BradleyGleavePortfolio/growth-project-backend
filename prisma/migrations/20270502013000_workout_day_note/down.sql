-- Reverse of 20270502013000_workout_day_note: drops the column it adds. Every workout and every other column
-- stays, and a client's day keeps the text it was made with; the notes on the workouts themselves are lost.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "WorkoutPlan"
  DROP COLUMN IF EXISTS "day_note";

COMMIT;
