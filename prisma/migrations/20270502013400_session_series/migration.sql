-- 20270502013400_session_series (SESSIONS-ROW-BE, operator Dupont): sessions know that they belong to one
-- row that repeats.
--
-- CoachingSession gains one nullable text column, no default:
--   series_id   the id of the first session of the row, on every session of it, the first one too;
--               null = this session stands alone
-- A row that repeats is real sessions, one per date; no rule is stored anywhere. Two rows of one client on the
-- same weekday and hour cannot be told apart by kind and time, and a moved session no longer stands on its
-- weekday: without the mark "this one and all that follow" would cancel sessions the coach did not mean.
-- ADD COLUMN only: no backfill (no session repeats yet) and no index (the one read by it is bounded by the
-- coach and the start, which "CoachingSession_coach_id_start_at_idx" serves).
-- Nullable with no default is a catalogue-only change on Postgres (no table rewrite).
-- Row rules unchanged: the policies are row policies with no column list, and the authenticated role may SELECT
-- only the columns named in 20270413000000, which this one is not. The server alone reads it, and its session
-- view hands out "repeats" and never the id.
-- Reverse: down.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "CoachingSession"
  ADD COLUMN IF NOT EXISTS "series_id" TEXT;

COMMIT;
