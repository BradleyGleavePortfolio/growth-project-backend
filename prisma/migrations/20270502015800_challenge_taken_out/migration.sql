-- 20270502015800_challenge_taken_out (CHALLENGE-STAY-BE): the coach takes a person out of a challenge.
-- community_challenge_participations.removed_at, removed_by_id: since when the person is out, and who did it. Null on
-- every row of today. The row stays with what was logged, so the coach can let the person back in (both null again).
-- The server asks removed_at in every read of a challenge (src/community/challenges/community-challenges.repository.ts).
-- One restrictive policy holds direct access to the same: community_challenge_participations_own_all lets a member read
-- and write their own row, so without it a person who is out could write themselves back in. Only the coach of the
-- community reads such a row, and nobody but the server's service-role connection writes the two columns.
-- Additive and forward-only. Reverse: down.sql. Live proof: test/rls/community-challenge-taken-out-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "community_challenge_participations"
  ADD COLUMN "removed_at" TIMESTAMPTZ(6),
  ADD COLUMN "removed_by_id" TEXT;
COMMENT ON COLUMN "community_challenge_participations"."removed_at" IS
  '20270502015800: since when the coach has this person out of the challenge, or null (CHALLENGE-STAY-BE).';
COMMENT ON COLUMN "community_challenge_participations"."removed_by_id" IS
  '20270502015800: who took the person out, or null.';

CREATE POLICY "community_challenge_participations_taken_out" ON "community_challenge_participations"
  AS RESTRICTIVE FOR ALL TO public
  USING ("removed_at" IS NULL OR app.is_community_workspace_coach("workspace_id"))
  WITH CHECK ("removed_at" IS NULL AND "removed_by_id" IS NULL);
COMMENT ON POLICY "community_challenge_participations_taken_out" ON "community_challenge_participations" IS
  '20270502015800: restrictive. A person who was taken out neither reads nor writes their row; only the server takes out or lets back in.';

COMMIT;
