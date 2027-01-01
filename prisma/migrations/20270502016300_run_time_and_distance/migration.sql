-- FREE-WORKOUT: a run, a walk, a ride, a row or a swim has a time, a way, or both, in place of a count.
-- Two empty columns: no row is rewritten and no app has to send them. Row security on "ExerciseSet" is unchanged: who may
-- read a logged exercise reads its time and its way with it. No location is stored.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ExerciseSet"
  ADD COLUMN "duration_seconds" INTEGER,
  ADD COLUMN "distance_meters" DOUBLE PRECISION;

COMMIT;
