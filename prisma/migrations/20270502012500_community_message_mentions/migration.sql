-- 20270502012500_community_message_mentions (COMMUNITY-MENTIONS-BE; 203-D62, #203-E124): whom a space chat message
-- names, one row per (message, person named). The server writes the rows with the message, in its transaction, only
-- for people who can read the space at that moment (src/community/messages/community-message-mentions.ts), and
-- reads them for every message read, Activity's Mentions filter and the mention push, filtered for the reader now.
-- No foreign keys, as community_message_images: community_messages is partitioned (key id, created_at), and a
-- deleted account's rows go by the erasure manifest (as the person named and as the author).
-- Row security, forced: a signed-in person reads a row only when they are its person named or its author, the space
-- opens to them now (app.community_can_access: a ban, a move or a lost package closes it) and the two are in no
-- block (app.users_in_block). No insert, update or delete policy: only the server's service-role connection writes,
-- and anon has no rights. Additive and forward-only: one new table, nothing else changes.
-- Reverse: down.sql. Live proof: test/rls/community-mentions-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "community_message_mentions" (
    "message_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "author_id" TEXT NOT NULL,
    "cohort_id" UUID NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_message_mentions_pkey" PRIMARY KEY ("message_id","user_id")
);

CREATE INDEX "community_message_mentions_user_id_idx" ON "community_message_mentions"("user_id");
CREATE INDEX "community_message_mentions_author_id_idx" ON "community_message_mentions"("author_id");

ALTER TABLE "community_message_mentions" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "community_message_mentions" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "community_message_mentions" FROM anon;

CREATE POLICY "community_message_mentions_read" ON "community_message_mentions" FOR SELECT TO public
  USING (app.current_user_id() IN ("user_id", "author_id")
         AND app.community_can_access("cohort_id", app.current_user_id())
         AND NOT app.users_in_block("author_id", "user_id"));
COMMENT ON POLICY "community_message_mentions_read" ON "community_message_mentions" IS
  '20270502012500: the person named and the author read a mention row while the space opens to them and they are in no block; nobody else.';
COMMENT ON TABLE "community_message_mentions" IS
  '20270502012500: whom a space chat message names (COMMUNITY-MENTIONS-BE); written only by the server, with the message.';

COMMIT;
