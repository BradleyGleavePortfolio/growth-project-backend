-- Down for 20270502016300_run_time_and_distance. The two numbers are gone; the words in each run's note stay.
-- Deploy the server without them first.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ExerciseSet" DROP COLUMN IF EXISTS "distance_meters", DROP COLUMN IF EXISTS "duration_seconds";

COMMIT;
