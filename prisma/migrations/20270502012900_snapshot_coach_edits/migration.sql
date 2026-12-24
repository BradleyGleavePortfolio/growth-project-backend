-- 20270502012900_snapshot_coach_edits (PLAN-DAYS-READ-BE, operator Dynasia): what a coach changed on one
-- client's planned day is kept beside the frozen exercises, so that a coach can see and take back a change.
--
-- ClientWorkoutAssignmentSnapshot gains one nullable JSON column, no default:
--   coach_edits_json   the day as first given, the versions kept and the exercise numbers used
--                      (src/workout-builder/plan-day-edits.ts has the form); null = no coach has changed the day
-- ADD COLUMN only: no backfill (nothing has been changed yet) and no index (no read filters on it).
-- Nullable with no default is a catalogue-only change on Postgres (no table rewrite).
-- No RLS change: this table's policies are row policies (20261215000000, 20270502000900) with no column
-- list, so they cover every column.
-- Reverse: down.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "ClientWorkoutAssignmentSnapshot"
  ADD COLUMN IF NOT EXISTS "coach_edits_json" JSONB;

COMMIT;
