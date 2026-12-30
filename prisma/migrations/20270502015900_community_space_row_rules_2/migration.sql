-- 20270502015900_community_space_row_rules_2 (SPACE-ROW-RULES-2-BE): rows of a space carry that space's community. The
-- same rule as 20270502015600, for the other tables whose rows name both: memberships, events, challenges, posts,
-- lessons and search entries. It asks the function that is there, app.community_space_in_workspace.
-- Two RESTRICTIVE policies on each table, one for insert and one for update. They AND with every rule that is there and
-- change none of them. The rows that exist are not read. The server's own connection bypasses row security and writes as
-- before, so the server of before and the one after both run on it.
-- One transaction for each table: only one table is held at a time, for as long as two rules take to write. It waits at
-- most 5 seconds for a table and then gives up. The tables done by then keep their rules, and a second run is fine.
-- Additive and forward-only. Reverse: down.sql. Live proof: test/rls/community-space-row-rules-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_memberships_space_of_workspace_insert" ON "community_memberships";
CREATE POLICY "community_memberships_space_of_workspace_insert" ON "community_memberships" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_memberships_space_of_workspace_insert" ON "community_memberships" IS
  '20270502015900: restrictive. The space of a membership is one of the community the row names.';
DROP POLICY IF EXISTS "community_memberships_space_of_workspace_update" ON "community_memberships";
CREATE POLICY "community_memberships_space_of_workspace_update" ON "community_memberships" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_memberships_space_of_workspace_update" ON "community_memberships" IS
  '20270502015900: restrictive. The same for a changed membership.';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_events_space_of_workspace_insert" ON "community_events";
CREATE POLICY "community_events_space_of_workspace_insert" ON "community_events" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_events_space_of_workspace_insert" ON "community_events" IS
  '20270502015900: restrictive. The space of a event is one of the community the row names.';
DROP POLICY IF EXISTS "community_events_space_of_workspace_update" ON "community_events";
CREATE POLICY "community_events_space_of_workspace_update" ON "community_events" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_events_space_of_workspace_update" ON "community_events" IS
  '20270502015900: restrictive. The same for a changed event.';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_challenges_space_of_workspace_insert" ON "community_challenges";
CREATE POLICY "community_challenges_space_of_workspace_insert" ON "community_challenges" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_challenges_space_of_workspace_insert" ON "community_challenges" IS
  '20270502015900: restrictive. The space of a challenge is one of the community the row names.';
DROP POLICY IF EXISTS "community_challenges_space_of_workspace_update" ON "community_challenges";
CREATE POLICY "community_challenges_space_of_workspace_update" ON "community_challenges" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_challenges_space_of_workspace_update" ON "community_challenges" IS
  '20270502015900: restrictive. The same for a changed challenge.';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_posts_space_of_workspace_insert" ON "community_posts";
CREATE POLICY "community_posts_space_of_workspace_insert" ON "community_posts" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_posts_space_of_workspace_insert" ON "community_posts" IS
  '20270502015900: restrictive. The space of a post is one of the community the row names.';
DROP POLICY IF EXISTS "community_posts_space_of_workspace_update" ON "community_posts";
CREATE POLICY "community_posts_space_of_workspace_update" ON "community_posts" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_posts_space_of_workspace_update" ON "community_posts" IS
  '20270502015900: restrictive. The same for a changed post.';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_classroom_posts_space_of_workspace_insert" ON "community_classroom_posts";
CREATE POLICY "community_classroom_posts_space_of_workspace_insert" ON "community_classroom_posts" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_classroom_posts_space_of_workspace_insert" ON "community_classroom_posts" IS
  '20270502015900: restrictive. The space of a lesson is one of the community the row names.';
DROP POLICY IF EXISTS "community_classroom_posts_space_of_workspace_update" ON "community_classroom_posts";
CREATE POLICY "community_classroom_posts_space_of_workspace_update" ON "community_classroom_posts" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_classroom_posts_space_of_workspace_update" ON "community_classroom_posts" IS
  '20270502015900: restrictive. The same for a changed lesson.';
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_search_entries_space_of_workspace_insert" ON "community_search_entries";
CREATE POLICY "community_search_entries_space_of_workspace_insert" ON "community_search_entries" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohortId", "workspaceId"));
COMMENT ON POLICY "community_search_entries_space_of_workspace_insert" ON "community_search_entries" IS
  '20270502015900: restrictive. The space of a search entry is one of the community the row names.';
DROP POLICY IF EXISTS "community_search_entries_space_of_workspace_update" ON "community_search_entries";
CREATE POLICY "community_search_entries_space_of_workspace_update" ON "community_search_entries" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohortId", "workspaceId"));
COMMENT ON POLICY "community_search_entries_space_of_workspace_update" ON "community_search_entries" IS
  '20270502015900: restrictive. The same for a changed search entry.';
COMMIT;
