-- COACH-SPACE-SETTINGS-BE (alm; 203-D62, #203-E124): the server pieces that Space settings (S2_k03_rename), Posting
-- (S2_k05_posting) and the welcome card (S2_d1_first) need. Additive and forward-only: two columns, one backfill of
-- the first, one function and one RESTRICTIVE policy. No row is deleted, no column or policy that exists is changed.
-- 1. community_cohorts.is_default_space (boolean, NOT NULL, default false): the space was made when the coach's
--    community was set up ("Every client starts here"). ensureWorkspaceForCoach writes it true on both setup spaces
--    (src/community/community.repository.ts). is_default on the reads stays as it is (derived: the lowest
--    sort_order), so Everyone never read as default and still does not; the new field says it is.
-- 2. community_cohorts.replies_enabled (boolean, NOT NULL, default true): the coach's Replies in threads switch per
--    space. Off, nobody adds a reply to a thread there (the server answers 403 community.space.replies_off on the
--    text, photo and voice reply paths); existing replies stay readable; a top-level message is unchanged.
-- 3. The backfill (between BACKFILL BEGIN and BACKFILL END; test/rls/community-space-settings-rls.spec.ts runs that
--    block byte for byte on sample rows, twice): it only turns false into true, so a second run changes nothing and
--    no stored true is ever undone. Only two code paths ever made a community (ensureWorkspaceForCoach and the demo
--    seed script), and both make the setup spaces before any other; spaces are archived, never deleted. The setup
--    spaces are found by when they were made (created_at), never by sort_order: a layout save
--    (COMMUNITY-LAYERS-BE, b#1272) rewrites sort_order, so a moved space must not gain or lose the flag. So:
--    (a) in every community, its earliest-made space (ties: lowest sort_order, then id): Announcements since C6-B1
--        (commit 50b229dd), "All members" before it (B-E2E-1) and in the demo seed, whatever the coach renamed it to;
--    (b) in a community made by ensureWorkspaceForCoach (slug coach-<coach id>), an announcement space and a chat
--        space made within 60 seconds of each other and within 60 seconds of the community's first space: C6-B1
--        writes both in one createMany. A space a coach made himself comes later, so it never matches; a community
--        made before C6-B1 had one setup space and gets one.
--    Production holds few communities; both columns are added with a constant default (no table rewrite on PG 11+).
-- 4. app.community_space_takes_replies(cohort): true when the space's replies are on. SECURITY DEFINER (owner
--    postgres, fixed search_path) so the caller's own row security cannot hide the space; it answers yes or no and
--    shows no row. Run rights: authenticated and service_role only. The new RESTRICTIVE INSERT policy
--    community_messages_space_replies_on ANDs with every other insert policy: a space row with a parent needs the
--    space's replies on. The server's own connection bypasses row security and applies the same rule
--    (CommunityMessagesService.replyParent, CommunityVoiceService.replyParent).
-- The file is safe to run again (IF NOT EXISTS, CREATE OR REPLACE, DROP POLICY IF EXISTS). Reverse: down.sql.

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "community_cohorts"
  ADD COLUMN IF NOT EXISTS "is_default_space" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN IF NOT EXISTS "replies_enabled" BOOLEAN NOT NULL DEFAULT true;

-- BACKFILL BEGIN (run byte for byte by test/rls/community-space-settings-rls.spec.ts)
UPDATE "community_cohorts" AS c
SET "is_default_space" = true
WHERE c."is_default_space" = false
  AND (
    c."id" = (
      SELECT f."id" FROM "community_cohorts" AS f
      WHERE f."workspace_id" = c."workspace_id"
      ORDER BY f."created_at", f."sort_order", f."id"
      LIMIT 1
    )
    OR (
      c."kind" IN ('announcement', 'chat')
      AND EXISTS (
        SELECT 1
        FROM "community_workspaces" AS w
        JOIN "community_cohorts" AS a ON a."workspace_id" = w."id" AND a."kind" = 'announcement'
        JOIN "community_cohorts" AS e ON e."workspace_id" = w."id" AND e."kind" = 'chat'
        WHERE w."id" = c."workspace_id"
          AND w."slug" = 'coach-' || w."coach_id"
          AND c."id" IN (a."id", e."id")
          AND abs(extract(epoch FROM (e."created_at" - a."created_at"))) < 60
          AND greatest(a."created_at", e."created_at") < (
            SELECT min(f."created_at") FROM "community_cohorts" AS f WHERE f."workspace_id" = w."id"
          ) + interval '60 seconds'
      )
    )
  );
-- BACKFILL END

CREATE OR REPLACE FUNCTION app.community_space_takes_replies(p_cohort_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT coalesce((SELECT c."replies_enabled" FROM public."community_cohorts" AS c WHERE c."id" = p_cohort_id), false)
$fn$;
ALTER FUNCTION app.community_space_takes_replies(uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION app.community_space_takes_replies(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.community_space_takes_replies(uuid) FROM anon;
GRANT EXECUTE ON FUNCTION app.community_space_takes_replies(uuid) TO authenticated, service_role;
COMMENT ON FUNCTION app.community_space_takes_replies(uuid) IS
  '20270502011740: the space takes thread replies (its coach left Replies in threads on). False for no such space.';

DROP POLICY IF EXISTS "community_messages_space_replies_on" ON "community_messages";
CREATE POLICY "community_messages_space_replies_on" ON "community_messages" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (
    "scope" <> 'cohort' OR "cohort_id" IS NULL OR "parent_message_id" IS NULL
    OR app.community_space_takes_replies("cohort_id")
  );
COMMENT ON POLICY "community_messages_space_replies_on" ON "community_messages" IS
  '20270502011740: restrictive. A thread reply in a space goes in only while that space takes replies. Top-level messages, DMs and Hall rows pass.';

COMMIT;
