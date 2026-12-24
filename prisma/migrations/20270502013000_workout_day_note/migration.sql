-- 20270502013000_workout_day_note (BUILDER-NOTE-BE, operator Dupont): one note of the coach on a workout,
-- for every client who gets the workout from then on.
--
-- WorkoutPlan gains one nullable text column, no default:
--   day_note   what the coach writes above the exercises, at most 280 letters (the autosave holds the limit);
--              null = no note. A client's day takes it as client_note when the day is made
-- ADD COLUMN only: no backfill (nobody has written a note yet) and no index (no read filters on it).
-- Nullable with no default is a catalogue-only change on Postgres (no table rewrite).
-- No RLS change: this table's policies are row policies with no column list, so they cover every column.
-- Reverse: down.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "WorkoutPlan"
  ADD COLUMN IF NOT EXISTS "day_note" TEXT;

COMMIT;
