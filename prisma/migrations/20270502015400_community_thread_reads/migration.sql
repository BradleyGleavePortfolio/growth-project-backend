-- 20270502015400_community_thread_reads (THREADS-BE; pages S2_c01_home, S2_c02_space, S2_c03_thread): how far a
-- person read each thread, and whether a reply also stands in its space.
-- community_thread_reads: one row per (person, thread first message), as community_thread_prefs (20270502009600). The
-- first message lives in the partitioned community_messages (key id, created_at), so there is no foreign key; the
-- server takes only a message of that thread and only moves the line forward. A person without a row reads by their
-- line in the space (community_space_reads), so no thread of today turns new.
-- Row security, forced: a person reads only their own rows. No insert, update or delete policy: only the server's
-- service-role connection writes, and anon has no rights. A person or a space that goes takes its rows along.
-- community_messages.in_space: true on every row of today and on every send that does not say otherwise. False is a
-- reply that stands in its thread alone ("Also send to Everyone" not ticked), so only a reply may hold it (the check).
-- community_messages_parent_message_id_created_at_idx: a thread's replies in order. Before it no index began with
-- parent_message_id. Only replies are in it.
-- Additive and forward-only. Reverse: down.sql. Live proof: test/rls/community-threads-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "community_messages" ADD COLUMN "in_space" BOOLEAN NOT NULL DEFAULT true;
ALTER TABLE "community_messages" ADD CONSTRAINT "community_messages_in_space_check"
  CHECK ("in_space" OR "parent_message_id" IS NOT NULL);
COMMENT ON COLUMN "community_messages"."in_space" IS
  '20270502015400: false on a reply that stands in its thread only, not in the space''s chat (THREADS-BE).';

CREATE INDEX "community_messages_parent_message_id_created_at_idx"
  ON "community_messages"("parent_message_id", "created_at") WHERE "parent_message_id" IS NOT NULL;

CREATE TABLE "community_thread_reads" (
    "user_id" TEXT NOT NULL,
    "thread_message_id" UUID NOT NULL,
    "cohort_id" UUID NOT NULL,
    "last_read_at" TIMESTAMPTZ(6) NOT NULL,

    CONSTRAINT "community_thread_reads_pkey" PRIMARY KEY ("user_id","thread_message_id")
);

CREATE INDEX "community_thread_reads_cohort_id_idx" ON "community_thread_reads"("cohort_id");

ALTER TABLE "community_thread_reads" ADD CONSTRAINT "community_thread_reads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "community_thread_reads" ADD CONSTRAINT "community_thread_reads_cohort_id_fkey" FOREIGN KEY ("cohort_id") REFERENCES "community_cohorts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "community_thread_reads" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "community_thread_reads" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "community_thread_reads" FROM anon;

CREATE POLICY "community_thread_reads_own_select" ON "community_thread_reads" FOR SELECT TO public
  USING ("user_id" = app.current_user_id());
COMMENT ON POLICY "community_thread_reads_own_select" ON "community_thread_reads" IS
  '20270502015400: a person reads only their own thread lines.';
COMMENT ON TABLE "community_thread_reads" IS
  '20270502015400: how far a person read a thread (its first message''s id), one row per person and thread (THREADS-BE); written only by the server.';

COMMIT;
