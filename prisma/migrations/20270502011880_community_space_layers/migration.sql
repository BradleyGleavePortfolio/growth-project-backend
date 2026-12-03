-- COMMUNITY-LAYERS-BE (203-D62, #203-E124): a coach puts spaces inside sections, up to 3 levels deep (owner
-- #C6S2-LAYERS-DEPTH "3 or 1 is fine"). Additive and forward-only: one nullable column, its index and foreign key,
-- and a trigger that holds the layout rules in the database for every writer (the server checks the same rules first,
-- src/community/cohorts/community-space-layout.ts):
--   - a parent is a section of the same community (never another coach's space, never a chat or announcement);
--   - a space holding others is a section; nothing sits inside itself (no cycle);
--   - at most 3 levels (level 1 = the top level).
-- A deleted (archived) space keeps its parent_id but counts for nothing below a space, as on the server (live only).
-- The check runs at commit (DEFERRABLE INITIALLY DEFERRED), so a layout saved row by row in one transaction is judged
-- as a whole, and under a lock on the community row (FOR NO KEY UPDATE, the lock the server's layout save takes), so
-- two layout changes of one community never interleave. Existing spaces all stay at the top level (parent_id NULL).

BEGIN;

SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "community_cohorts" ADD COLUMN "parent_id" UUID;
CREATE INDEX "community_cohorts_parent_id_idx" ON "community_cohorts"("parent_id");
ALTER TABLE "community_cohorts" ADD CONSTRAINT "community_cohorts_parent_id_fkey"
  FOREIGN KEY ("parent_id") REFERENCES "community_cohorts"("id") ON DELETE SET NULL ON UPDATE CASCADE;

CREATE OR REPLACE FUNCTION app.community_space_layout_check()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $fn$
DECLARE
  r record;
  up record;
  lvl int := 1;
  below int;
  strays boolean;
BEGIN
  SELECT c."workspace_id" INTO r FROM public."community_cohorts" c WHERE c."id" = NEW."id";
  IF NOT FOUND THEN RETURN NULL; END IF;
  PERFORM 1 FROM public."community_workspaces" w WHERE w."id" = r."workspace_id" FOR NO KEY UPDATE;
  -- After the lock: a fresh read of the row as committed work and this transaction leave it.
  SELECT c."id", c."workspace_id", c."parent_id", c."kind" INTO r FROM public."community_cohorts" c WHERE c."id" = NEW."id";
  up := r;
  WHILE up."parent_id" IS NOT NULL LOOP
    IF up."parent_id" = r."id" THEN
      RAISE EXCEPTION 'community_space_layout: space % sits inside itself', r."id" USING ERRCODE = 'check_violation';
    END IF;
    SELECT c."id", c."workspace_id", c."parent_id", c."kind" INTO up FROM public."community_cohorts" c WHERE c."id" = up."parent_id";
    IF NOT FOUND OR up."workspace_id" <> r."workspace_id" OR up."kind" <> 'section' THEN
      RAISE EXCEPTION 'community_space_layout: the parent of space % is not a section of its community', r."id"
        USING ERRCODE = 'check_violation';
    END IF;
    lvl := lvl + 1;
    IF lvl > 3 THEN
      RAISE EXCEPTION 'community_space_layout: space % sits deeper than 3 levels', r."id" USING ERRCODE = 'check_violation';
    END IF;
  END LOOP;
  WITH RECURSIVE inside AS (
    SELECT c."id", c."workspace_id", 1 AS "n" FROM public."community_cohorts" c WHERE c."parent_id" = r."id" AND c."archived_at" IS NULL
    UNION ALL
    SELECT c."id", c."workspace_id", i."n" + 1 FROM public."community_cohorts" c JOIN inside i ON c."parent_id" = i."id"
    WHERE i."n" < 3 AND c."archived_at" IS NULL
  )
  SELECT max(i."n"), bool_or(i."workspace_id" <> r."workspace_id") INTO below, strays FROM inside i;
  IF below IS NOT NULL AND (r."kind" <> 'section' OR strays OR lvl + below > 3) THEN
    RAISE EXCEPTION 'community_space_layout: what sits inside space % breaks the layout rules', r."id"
      USING ERRCODE = 'check_violation';
  END IF;
  RETURN NULL;
END
$fn$;
ALTER FUNCTION app.community_space_layout_check() OWNER TO postgres;
REVOKE ALL ON FUNCTION app.community_space_layout_check() FROM PUBLIC, anon, authenticated;
COMMENT ON FUNCTION app.community_space_layout_check() IS
  '20270502011730 COMMUNITY-LAYERS-BE: at commit, under a lock on the community row, refuses (23514) a space whose parent is not a section of the same community, a cycle, a space holding others that is not a section, and anything deeper than 3 levels.';

CREATE CONSTRAINT TRIGGER "community_cohorts_layout_insert"
  AFTER INSERT ON "community_cohorts"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  WHEN (NEW."parent_id" IS NOT NULL)
  EXECUTE FUNCTION app.community_space_layout_check();

CREATE CONSTRAINT TRIGGER "community_cohorts_layout_update"
  AFTER UPDATE OF "parent_id", "kind", "workspace_id" ON "community_cohorts"
  DEFERRABLE INITIALLY DEFERRED
  FOR EACH ROW
  EXECUTE FUNCTION app.community_space_layout_check();

COMMIT;
