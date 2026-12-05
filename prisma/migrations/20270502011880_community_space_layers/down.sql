-- Down for 20270502011730_community_space_layers (COMMUNITY-LAYERS-BE). Drops the layout triggers, their function and
-- the parent link: every space goes back to the top level; sort_order keeps the order last saved.

BEGIN;
SET LOCAL lock_timeout = '5s';

DROP TRIGGER IF EXISTS "community_cohorts_layout_update" ON "community_cohorts";
DROP TRIGGER IF EXISTS "community_cohorts_layout_insert" ON "community_cohorts";
DROP FUNCTION IF EXISTS app.community_space_layout_check();
ALTER TABLE "community_cohorts" DROP CONSTRAINT IF EXISTS "community_cohorts_parent_id_fkey";
DROP INDEX IF EXISTS "community_cohorts_parent_id_idx";
ALTER TABLE "community_cohorts" DROP COLUMN IF EXISTS "parent_id";

COMMIT;
