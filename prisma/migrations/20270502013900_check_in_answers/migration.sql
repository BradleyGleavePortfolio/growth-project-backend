-- 20270502013900_check_in_answers (CHECKIN-KEPT-BE, operator Dupont): what a client answers to a coach's own
-- questions is kept with the check-in of that day.
--
-- CheckIn gains one nullable JSON column, no default:
--   answers   each check-in of a package that was answered on this day, with the questions as they were asked
--             (src/check-ins/check-in-questions.ts has the form); null = nothing was asked
-- ADD COLUMN only: no backfill (nothing has been asked yet) and no index (it is read within one client's rows,
-- which the index on user_id and date finds).
-- Nullable with no default is a catalogue-only change on Postgres (no table rewrite).
-- No RLS change: check_in_owner_all, check_in_client_all, check_in_coach_select (the coach of now since
-- 20270502000100), check_in_current_coach_insert and check_in_current_coach_update (20260607000000) are row
-- policies with no column list, so they cover every column: whoever may read a check-in reads its answers.
-- Reverse: down.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "CheckIn"
  ADD COLUMN IF NOT EXISTS "answers" JSONB;

COMMIT;
