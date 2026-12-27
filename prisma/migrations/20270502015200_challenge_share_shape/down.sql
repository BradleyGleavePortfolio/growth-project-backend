-- Reverse of 20270502015200_challenge_share_shape: the check as 20270211000000 (section 5) wrote it.
--
-- First the opt-in rows without a space go, else the old check cannot come back: it refuses them. Whoever
-- shared progress on a challenge for the whole community is off its board then and has to say yes again (not
-- before the migration is back). What a person logged on the challenge stays, and so do the opt-in rows of a
-- challenge in a space, every comment and every message.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DELETE FROM "community_messages"
 WHERE "scope" = 'cohort' AND "cohort_id" IS NULL AND "plan_context_type" = 'community_challenge_optin';

ALTER TABLE "community_messages" DROP CONSTRAINT IF EXISTS "community_messages_scope_shape_check";
ALTER TABLE "community_messages" ADD CONSTRAINT "community_messages_scope_shape_check" CHECK (
    (
        "scope" = 'cohort'
        AND "dm_key" IS NULL
        AND (
            "cohort_id" IS NOT NULL
            OR (
                "plan_context_type" IS NOT NULL
                AND "plan_context_type" IN ('community_post_comment', 'community_challenge_comment')
                AND "plan_context_id" IS NOT NULL
            )
        )
    ) IS TRUE
    OR ("scope" = 'dm' AND "cohort_id" IS NULL AND "dm_key" IS NOT NULL) IS TRUE
);

COMMIT;
