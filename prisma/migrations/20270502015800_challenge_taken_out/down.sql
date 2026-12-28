-- Down for 20270502015800_challenge_taken_out (CHALLENGE-STAY-BE). Everybody who was taken out of a challenge is back in
-- it, with what they logged; who took them out is forgotten. Deploy the server without CHALLENGE-STAY-BE first.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DROP POLICY IF EXISTS "community_challenge_participations_taken_out" ON "community_challenge_participations";
ALTER TABLE "community_challenge_participations"
  DROP COLUMN IF EXISTS "removed_by_id",
  DROP COLUMN IF EXISTS "removed_at";

COMMIT;
