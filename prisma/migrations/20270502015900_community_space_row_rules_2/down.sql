-- Down for 20270502015900_community_space_row_rules_2 (SPACE-ROW-RULES-2-BE): takes the twelve rules away, one table at a
-- time. The function belongs to 20270502015600 and stays. No row is read or changed.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_memberships_space_of_workspace_insert" ON "community_memberships";
DROP POLICY IF EXISTS "community_memberships_space_of_workspace_update" ON "community_memberships";
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_events_space_of_workspace_insert" ON "community_events";
DROP POLICY IF EXISTS "community_events_space_of_workspace_update" ON "community_events";
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_challenges_space_of_workspace_insert" ON "community_challenges";
DROP POLICY IF EXISTS "community_challenges_space_of_workspace_update" ON "community_challenges";
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_posts_space_of_workspace_insert" ON "community_posts";
DROP POLICY IF EXISTS "community_posts_space_of_workspace_update" ON "community_posts";
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_classroom_posts_space_of_workspace_insert" ON "community_classroom_posts";
DROP POLICY IF EXISTS "community_classroom_posts_space_of_workspace_update" ON "community_classroom_posts";
COMMIT;

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';
DROP POLICY IF EXISTS "community_search_entries_space_of_workspace_insert" ON "community_search_entries";
DROP POLICY IF EXISTS "community_search_entries_space_of_workspace_update" ON "community_search_entries";
COMMIT;
