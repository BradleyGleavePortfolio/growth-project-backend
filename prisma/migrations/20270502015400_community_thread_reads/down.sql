-- Down for 20270502015400_community_thread_reads (THREADS-BE). Drops every person's thread lines, and every reply that
-- stood in its thread alone stands in its space again, as each reply did before. Deploy the server without THREADS-BE
-- first.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP TABLE IF EXISTS "community_thread_reads";
DROP INDEX IF EXISTS "community_messages_parent_message_id_created_at_idx";
ALTER TABLE "community_messages" DROP CONSTRAINT IF EXISTS "community_messages_in_space_check";
ALTER TABLE "community_messages" DROP COLUMN IF EXISTS "in_space";

COMMIT;
