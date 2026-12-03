-- 20270502011771_community_activity_reads (COMMUNITY-ACTIVITY-BE; 203-D62, #203-E124): the Activity feed's read
-- marker, one row per (person, community): everything in that community's Activity up to last_read_at is read
-- ("Mark all as read", POST /community/me/activity/read). A row of the feed is unread while it is newer than this
-- marker and newer than the person's read line in its space (community_space_reads.last_read_at).
-- Row security, forced: a person reads only their own rows, and inserts, changes or deletes one only while a space
-- of that community opens to them now (app.community_activity_open over app.community_can_access: a ban, a move to
-- another coach or a lost package closes it). The server (service role) keeps every row. Additive and forward-only:
-- one new table and one new read-only function, nothing else changes.
-- Reverse: down.sql. Live proof: test/rls/community-activity-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "community_activity_reads" (
    "user_id" TEXT NOT NULL,
    "workspace_id" UUID NOT NULL,
    "last_read_at" TIMESTAMPTZ(6) NOT NULL,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_activity_reads_pkey" PRIMARY KEY ("user_id","workspace_id")
);

CREATE INDEX "community_activity_reads_workspace_id_idx" ON "community_activity_reads"("workspace_id");

ALTER TABLE "community_activity_reads" ADD CONSTRAINT "community_activity_reads_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "community_activity_reads" ADD CONSTRAINT "community_activity_reads_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "community_workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- The one rule for "a community this person reads now", for the row policies below and the server's scope
-- (src/community/activity/community-activity.service.ts asks it too): a space of that community that is not archived,
-- in a community that is not archived, which app.community_can_access opens to them. Unlike
-- app.community_workspace_open it also counts a public space (Activity covers every space the person reads).
CREATE FUNCTION app.community_activity_open(p_workspace_id uuid, p_user_id text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT EXISTS (SELECT 1 FROM public."community_cohorts" c
                 JOIN public."community_workspaces" w ON w."id" = c."workspace_id"
                 WHERE c."workspace_id" = p_workspace_id AND c."archived_at" IS NULL AND w."archived_at" IS NULL
                   AND app.community_can_access(c."id", p_user_id))
$fn$;
ALTER FUNCTION app.community_activity_open(uuid, text) OWNER TO postgres;
REVOKE ALL ON FUNCTION app.community_activity_open(uuid, text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.community_activity_open(uuid, text) FROM anon;
GRANT EXECUTE ON FUNCTION app.community_activity_open(uuid, text) TO authenticated, service_role;
COMMENT ON FUNCTION app.community_activity_open(uuid, text) IS
  '20270502011771: true when a space of the community (not archived, in a community not archived) opens to the person now (app.community_can_access).';

ALTER TABLE "community_activity_reads" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "community_activity_reads" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "community_activity_reads" FROM anon;

-- One policy per command (the b#1137 pattern): a person keeps reading their own row after they lose the community,
-- but every write needs the community open to them now.
CREATE POLICY "community_activity_reads_own_select" ON "community_activity_reads" FOR SELECT TO public
  USING ("user_id" = app.current_user_id());
CREATE POLICY "community_activity_reads_own_insert" ON "community_activity_reads" FOR INSERT TO public
  WITH CHECK ("user_id" = app.current_user_id() AND app.community_activity_open("workspace_id", "user_id"));
CREATE POLICY "community_activity_reads_own_update" ON "community_activity_reads" FOR UPDATE TO public
  USING ("user_id" = app.current_user_id() AND app.community_activity_open("workspace_id", "user_id"))
  WITH CHECK ("user_id" = app.current_user_id() AND app.community_activity_open("workspace_id", "user_id"));
CREATE POLICY "community_activity_reads_own_delete" ON "community_activity_reads" FOR DELETE TO public
  USING ("user_id" = app.current_user_id() AND app.community_activity_open("workspace_id", "user_id"));
COMMENT ON POLICY "community_activity_reads_own_select" ON "community_activity_reads" IS
  '20270502011771: a person reads only their own Activity marker rows, even after they lose the community.';
COMMENT ON POLICY "community_activity_reads_own_insert" ON "community_activity_reads" IS
  '20270502011771: a person adds a marker row only for themselves and a community with a space they can read now.';
COMMENT ON POLICY "community_activity_reads_own_update" ON "community_activity_reads" IS
  '20270502011771: a person changes their own marker row only while a space of that community opens to them.';
COMMENT ON POLICY "community_activity_reads_own_delete" ON "community_activity_reads" IS
  '20270502011771: a person deletes their own marker row only while a space of that community opens to them.';
COMMENT ON TABLE "community_activity_reads" IS
  '20270502011771: the Activity feed read marker, one row per person and community (Mark all as read).';

COMMIT;
