-- 20270502015600_community_space_row_rules (SPACE-ROW-RULES-BE): the database checks that a message's space and
-- community belong together, and the same for a voice note.
-- app.community_space_in_workspace(cohort, workspace): true when the space is one of that community's, or when the row
-- names no space (a direct message, a comment in the Hall). One read by the key of community_cohorts. SECURITY DEFINER
-- with a fixed search_path, so the caller's own row security cannot hide the space; it answers yes or no and shows no
-- row. Run rights: authenticated and service_role only.
-- Four RESTRICTIVE policies, one for insert and one for update on community_messages and on community_voice_notes. They
-- AND with every rule that is there, the older insert rule and the two title rules of 20270502015300 included, so none
-- of those changes. The rows that exist are not read. The server's own connection bypasses row security and writes as
-- before.
-- Reactions, pins, mentions and photos need nothing: app.community_response_target_open takes a reaction's community
-- from its message, and the other three have no rule that lets anyone but the server write.
-- Additive and forward-only. Reverse: down.sql. Live proof: test/rls/community-space-row-rules-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE FUNCTION app.community_space_in_workspace(p_cohort_id uuid, p_workspace_id uuid)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = pg_catalog, public
AS $fn$
  SELECT p_cohort_id IS NULL OR EXISTS (
    SELECT 1 FROM public."community_cohorts" c
    WHERE c."id" = p_cohort_id AND c."workspace_id" = p_workspace_id
  )
$fn$;
ALTER FUNCTION app.community_space_in_workspace(uuid, uuid) OWNER TO postgres;
REVOKE ALL ON FUNCTION app.community_space_in_workspace(uuid, uuid) FROM PUBLIC, anon;
GRANT EXECUTE ON FUNCTION app.community_space_in_workspace(uuid, uuid) TO authenticated, service_role;
COMMENT ON FUNCTION app.community_space_in_workspace(uuid, uuid) IS
  '20270502015600: the space is one of that community''s, or the row names no space.';

CREATE POLICY "community_messages_space_of_workspace_insert" ON "community_messages" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_messages_space_of_workspace_insert" ON "community_messages" IS
  '20270502015600: restrictive. The space of a message is one of the community the row names.';
CREATE POLICY "community_messages_space_of_workspace_update" ON "community_messages" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_messages_space_of_workspace_update" ON "community_messages" IS
  '20270502015600: restrictive. The same for a changed message.';

CREATE POLICY "community_voice_notes_space_of_workspace_insert" ON "community_voice_notes" AS RESTRICTIVE FOR INSERT TO public
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_voice_notes_space_of_workspace_insert" ON "community_voice_notes" IS
  '20270502015600: restrictive. The space of a voice note is one of the community the row names.';
CREATE POLICY "community_voice_notes_space_of_workspace_update" ON "community_voice_notes" AS RESTRICTIVE FOR UPDATE TO public
  USING (true)
  WITH CHECK (app.community_space_in_workspace("cohort_id", "workspace_id"));
COMMENT ON POLICY "community_voice_notes_space_of_workspace_update" ON "community_voice_notes" IS
  '20270502015600: restrictive. The same for a changed voice note.';

COMMIT;
