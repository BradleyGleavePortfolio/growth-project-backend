-- Down for 20270502015600_community_space_row_rules (SPACE-ROW-RULES-BE): takes the four rules away, then the function
-- once no rule uses it. No row is read or changed.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP POLICY IF EXISTS "community_messages_space_of_workspace_insert" ON "community_messages";
DROP POLICY IF EXISTS "community_messages_space_of_workspace_update" ON "community_messages";
DROP POLICY IF EXISTS "community_voice_notes_space_of_workspace_insert" ON "community_voice_notes";
DROP POLICY IF EXISTS "community_voice_notes_space_of_workspace_update" ON "community_voice_notes";
DROP FUNCTION IF EXISTS app.community_space_in_workspace(uuid, uuid);

COMMIT;
