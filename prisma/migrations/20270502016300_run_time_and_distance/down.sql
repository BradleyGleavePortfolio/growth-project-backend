-- Down for 20270502016300_run_time_and_distance. The numbers and the time it began are gone; the words in the notes stay.
-- Deploy the server without them first.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ExerciseSet"
  DROP COLUMN IF EXISTS "distance_meters",
  DROP COLUMN IF EXISTS "duration_seconds",
  DROP COLUMN IF EXISTS "seconds_per_set";

ALTER TABLE "WorkoutSession" DROP COLUMN IF EXISTS "started_at";

COMMIT;
