-- 20270502012800_coach_thread_done (NEEDS-ANSWER-BE; #DYN-D1 op 1, #DYN-E24): "Done" on a client the coach has read
-- and not answered. CoachThreadState.done_up_to is the created_at of the newest client message the coach side marked
-- done, kept on one row per thread: the row whose user_id is the thread's coach (the head coach), whoever taps.
-- Nullable with no default, so the ADD changes the catalog only (no table rewrite); no row is read or written here.
-- Nothing else is needed: the table's forced row security already covers every column (the coach reads and writes only
-- their own row, the client never sees it: test/messaging/rls/coach-thread-state-rls.live.spec.ts), the unique key
-- (user_id, coach_id, client_id) is the one the write uses, and the account deletion list already takes the rows.
-- Reverse: down.sql. Live proof: test/rls/unanswered-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "CoachThreadState" ADD COLUMN "done_up_to" TIMESTAMP(3);

COMMIT;
