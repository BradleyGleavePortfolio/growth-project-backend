-- 20270502012600_community_dm_state (DM-PARITY-READ-BE, owner 203-D67, #ALM-E56 "DM's should be as close to spaces
-- as possible"): the read line of a one-to-one chat, as community_space_reads holds a space chat's (20270502009300).
-- The timestamp is re-picked at merge, above main's newest (scripts/ci/migration-order.js).
--
-- community_dm_state holds one row per (person, DM): the message they read up to and its stored time. A DM has no
-- thread row. Its key is dm_key, "<workspace id>:<lower user id>:<higher user id>" (CommunityDmsRepository.dmKey),
-- the same value as community_messages.dm_key. It is the read half of community_space_reads, nothing else.
-- Row security, forced:
--   own rows: a person reads, adds and changes only their own row (app.current_user_id(), the function the
--     community_space_reads policies use),
--   the party arm (RESTRICTIVE, every command): only for a DM the caller is one of the two people of, read off the
--     key (the party test of 20270502011400 on community_messages: sender or recipient), and a key that is not
--     exactly three parts matches no one,
--   adding or changing a row also needs no block either way between the two (app.users_in_block, 20270502008900),
--     so a blocked pair cannot move a read line. A person keeps reading their own row, as a space read row.
--     The policies ask it through app.community_dm_key_unblocked: a policy that names a function holds it, and
--     20270502008900's down.sql drops app.users_in_block; a function body names it without holding it, as the
--     bodies of 20270502011500 and 20270502011600 do.
-- No DELETE policy: only the server (service role) deletes, for the erasure manifest. The server's own reads and
-- writes run as a role that bypasses row security, so no request path changes. This binds any reader that runs as
-- authenticated with app.current_user_id set.
-- Reverse: down.sql (drops the table: every read line is lost and DM counts start again from all unread).
-- Live proof: test/rls/community-dm-state-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "community_dm_state" (
    "user_id" TEXT NOT NULL,
    "dm_key" VARCHAR(160) NOT NULL,
    "last_read_at" TIMESTAMPTZ(6),
    "last_read_message_id" UUID,
    "updated_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_dm_state_pkey" PRIMARY KEY ("user_id","dm_key")
);

ALTER TABLE "community_dm_state" ADD CONSTRAINT "community_dm_state_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "community_dm_state" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "community_dm_state" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "community_dm_state" FROM anon;

-- True when no block stands either way between the two people of a DM key. Invoker rights: app.users_in_block is
-- the security-definer reader of the block list.
CREATE FUNCTION app.community_dm_key_unblocked(p_dm_key text)
RETURNS boolean
LANGUAGE sql
STABLE
SET search_path = pg_catalog, public
AS 'SELECT NOT app.users_in_block(split_part(p_dm_key, '':'', 2), split_part(p_dm_key, '':'', 3))';
ALTER FUNCTION app.community_dm_key_unblocked(text) OWNER TO postgres;
REVOKE ALL ON FUNCTION app.community_dm_key_unblocked(text) FROM PUBLIC;
REVOKE ALL ON FUNCTION app.community_dm_key_unblocked(text) FROM anon;
GRANT EXECUTE ON FUNCTION app.community_dm_key_unblocked(text) TO authenticated, service_role;
COMMENT ON FUNCTION app.community_dm_key_unblocked(text) IS
  '20270502012600: true when no block stands either way between the two people of a DM key (app.users_in_block, asked from a body so that 20270502008900''s down.sql can still drop it).';

CREATE POLICY "community_dm_state_party" ON "community_dm_state" AS RESTRICTIVE FOR ALL TO public
  USING (split_part("dm_key", ':', 4) = ''
         AND app.current_user_id() IN (split_part("dm_key", ':', 2), split_part("dm_key", ':', 3)))
  WITH CHECK (split_part("dm_key", ':', 4) = ''
         AND app.current_user_id() IN (split_part("dm_key", ':', 2), split_part("dm_key", ':', 3)));
CREATE POLICY "community_dm_state_own_select" ON "community_dm_state" FOR SELECT TO public
  USING ("user_id" = app.current_user_id());
CREATE POLICY "community_dm_state_own_insert" ON "community_dm_state" FOR INSERT TO public
  WITH CHECK ("user_id" = app.current_user_id()
              AND app.community_dm_key_unblocked("dm_key"));
CREATE POLICY "community_dm_state_own_update" ON "community_dm_state" FOR UPDATE TO public
  USING ("user_id" = app.current_user_id()
         AND app.community_dm_key_unblocked("dm_key"))
  WITH CHECK ("user_id" = app.current_user_id()
              AND app.community_dm_key_unblocked("dm_key"));
COMMENT ON POLICY "community_dm_state_party" ON "community_dm_state" IS
  '20270502012600: a read line only for a DM the caller is one of the two people of, read off dm_key.';
COMMENT ON POLICY "community_dm_state_own_select" ON "community_dm_state" IS
  '20270502012600: a person reads only their own DM read lines, also while a block stands.';
COMMENT ON POLICY "community_dm_state_own_insert" ON "community_dm_state" IS
  '20270502012600: a person adds a read line only for themselves, in a DM with no block either way.';
COMMENT ON POLICY "community_dm_state_own_update" ON "community_dm_state" IS
  '20270502012600: a person moves only their own read line, in a DM with no block either way.';

COMMIT;
