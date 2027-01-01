-- FREE-WORKOUT: what a workout of the client's own can hold beside counts and pounds.
--   "ExerciseSet"."seconds_per_set"                       the seconds each set was held (a plank), as its counts are held
--   "ExerciseSet"."duration_seconds", "distance_meters"   the time and the way of a run, a walk, a ride, a row or a swim
--   "WorkoutSession"."started_at"                         when it began; "date" stays its day, "created_at" when it was saved
-- New columns, empty for every row there is: no row is rewritten and no app has to send them. Row security on both tables
-- is unchanged: who may read a workout reads these with it. No location is stored.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "WorkoutSession" ADD COLUMN "started_at" TIMESTAMP(3);

ALTER TABLE "ExerciseSet"
  ADD COLUMN "seconds_per_set" INTEGER[] DEFAULT ARRAY[]::INTEGER[],
  ADD COLUMN "duration_seconds" INTEGER,
  ADD COLUMN "distance_meters" DOUBLE PRECISION;

COMMIT;
