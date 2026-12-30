-- 20270502013800_tour_state (TOUR-KEEP-BE, #203-E165): the account remembers that a person skipped the tour of the
-- app and which tips they have seen, so that a new phone, a reinstall or a second phone does not show it again.
--
-- UserPreferences (one row a person at most, clients and coaches alike) gains two columns:
--   tour_skipped_at   when the person first skipped the tour, UTC; null = not skipped
--   tour_seen         the ids of the tips seen, in order; the server keeps them unique and 60 at most
-- Both are catalogue-only changes on Postgres: one is nullable with no default, the other has a constant default.
-- No table is rewritten, nothing is backfilled, and no index is needed (every read is by the unique user_id).
-- No RLS change: the table's three policies (20270125000000) are row policies with no column list and its rights are
-- granted on the whole table, so they cover both columns: only the backend reaches them, never anon or authenticated.
-- The account deletion list and the download already take the whole row.
-- Reverse: down.sql. Live proof: test/rls/tour-keep-rls.spec.ts.

BEGIN;

SET LOCAL lock_timeout = '5s';

ALTER TABLE "UserPreferences"
  ADD COLUMN IF NOT EXISTS "tour_skipped_at" TIMESTAMP(3),
  ADD COLUMN IF NOT EXISTS "tour_seen" TEXT[] NOT NULL DEFAULT '{}';

COMMIT;
