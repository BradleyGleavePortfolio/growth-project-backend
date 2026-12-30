-- Down for 20270502015300_community_space_pins (CHAT-PIN-BE). Drops every pin and every title: messages keep their
-- words, no space has a pin, and an announcement reads as its body alone. Deploy the server without CHAT-PIN-BE first.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP TRIGGER IF EXISTS "community_messages_gone_takes_pin" ON "community_messages";
DROP TRIGGER IF EXISTS "community_messages_hidden_takes_pin" ON "community_messages";
DROP FUNCTION IF EXISTS public.community_pin_follows_message();
DROP TABLE IF EXISTS "community_space_pins";
DROP POLICY IF EXISTS "community_messages_title_coach_update" ON "community_messages";
DROP POLICY IF EXISTS "community_messages_title_coach_insert" ON "community_messages";
ALTER TABLE "community_messages" DROP COLUMN IF EXISTS "title";

COMMIT;
