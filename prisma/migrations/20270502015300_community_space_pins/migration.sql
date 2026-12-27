-- 20270502015300_community_space_pins (CHAT-PIN-BE; pages S2_c02_space, S2_k07_announce, S2_d2_announce): the message
-- a coach pins on top of a space, and an announcement's title.
-- community_space_pins: one row per space (the space is the key), so a space has at most one pin and a new one
-- replaces it. message_id and message_created_at are the message's key: community_messages is partitioned (key id,
-- created_at), so there is no foreign key, as 20270502012500 explains. Every read asks that the message is still a
-- live first message of that space (src/community/messages/community-space-pin.service.ts).
-- community_messages.title: null on every row of today. Only the space's coach gives a message a title: the server
-- refuses anyone else (403 community.message.coach_only), and the two restrictive policies hold direct writes to it.
-- The pin follows its message: community_pin_follows_message takes the pin row in the same transaction when the
-- message is hidden (deleted_at set) or its row goes. A trigger, because six writers hide a space message (the
-- author's delete, the coach's removal, the report queue's Hide, the photo and the voice routes, the account
-- deletion), so none of them can forget it. SECURITY DEFINER, fixed search_path: no one may write a pin row directly.
-- Row security on the pins, forced: whoever app.community_can_access lets into the space reads its row. No insert,
-- update or delete policy: only the server's service-role connection writes, and anon has no rights.
-- Additive and forward-only. Reverse: down.sql. Live proof: test/rls/community-space-pins-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "community_messages" ADD COLUMN "title" VARCHAR(160);
COMMENT ON COLUMN "community_messages"."title" IS
  '20270502015300: the title of a coach''s message in a space, or null (CHAT-PIN-BE).';

CREATE POLICY "community_messages_title_coach_insert" ON "community_messages" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK ("title" IS NULL OR app.is_community_workspace_coach("workspace_id"));
COMMENT ON POLICY "community_messages_title_coach_insert" ON "community_messages" IS
  '20270502015300: restrictive. Only the coach of the community writes a message with a title.';
CREATE POLICY "community_messages_title_coach_update" ON "community_messages" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK ("title" IS NULL OR app.is_community_workspace_coach("workspace_id"));
COMMENT ON POLICY "community_messages_title_coach_update" ON "community_messages" IS
  '20270502015300: restrictive. Only the coach of the community leaves a title on a changed message.';

CREATE TABLE "community_space_pins" (
    "cohort_id" UUID NOT NULL,
    "message_id" UUID NOT NULL,
    "message_created_at" TIMESTAMPTZ(6) NOT NULL,
    "pinned_by_id" TEXT NOT NULL,
    "pinned_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_space_pins_pkey" PRIMARY KEY ("cohort_id")
);

ALTER TABLE "community_space_pins" ADD CONSTRAINT "community_space_pins_cohort_id_fkey" FOREIGN KEY ("cohort_id") REFERENCES "community_cohorts"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "community_space_pins" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "community_space_pins" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "community_space_pins" FROM anon;

CREATE POLICY "community_space_pins_read" ON "community_space_pins" FOR SELECT TO public
  USING (app.community_can_access("cohort_id", app.current_user_id()));
COMMENT ON POLICY "community_space_pins_read" ON "community_space_pins" IS
  '20270502015300: whoever the space opens to now reads which message is pinned there.';
COMMENT ON TABLE "community_space_pins" IS
  '20270502015300: the message a coach pinned on top of a space, at most one (CHAT-PIN-BE); written only by the server.';

CREATE OR REPLACE FUNCTION public.community_pin_follows_message()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  DELETE FROM public."community_space_pins" p
   WHERE p."cohort_id" = OLD."cohort_id" AND p."message_id" = OLD."id";
  RETURN NULL;
END
$function$;

REVOKE ALL ON FUNCTION public.community_pin_follows_message() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION public.community_pin_follows_message() IS
  '20270502015300: a hidden or deleted message takes its pin with it, in the same transaction.';

CREATE TRIGGER "community_messages_hidden_takes_pin"
  AFTER UPDATE OF "deleted_at" ON "community_messages"
  FOR EACH ROW
  WHEN (NEW."deleted_at" IS NOT NULL AND OLD."cohort_id" IS NOT NULL)
  EXECUTE FUNCTION public.community_pin_follows_message();
CREATE TRIGGER "community_messages_gone_takes_pin"
  AFTER DELETE ON "community_messages"
  FOR EACH ROW
  WHEN (OLD."cohort_id" IS NOT NULL)
  EXECUTE FUNCTION public.community_pin_follows_message();

COMMIT;
