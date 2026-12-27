-- 20270502015200_challenge_share_shape (CHALLENGE-SHARE-FIX-BE): a client's yes to the board of a challenge
-- for the whole community can be stored.
--
-- That yes is a row of community_messages with plan_context_type 'community_challenge_optin' and the space of
-- the challenge (CommunityChallengesRepository.setOptIn). A challenge for the whole community has no space, and
-- community_messages_scope_shape_check took a row without a space only for the two kinds of comment, so the
-- row was refused (23514) and PUT /community/challenges/:id/leaderboard-opt-in answered 500.
--
-- The check comes back word for word as 20270211000000 (section 5) wrote it, with the opt-in as the third
-- value of its list. Every IS TRUE stays (B-610-7): a CHECK refuses only FALSE, so an arm that a NULL leaves
-- unknown has to count as a no. A plain chat message still needs its space, and a direct message is unchanged.
--
-- Written on the parent: Postgres gives the check to every partition, and a month made later takes it too
-- (read back in test/community/rls/community-message-shape.live.spec.ts).
-- Every row that passes the old check passes this one. Adding it reads the table once, small at v1 size; the
-- short lock_timeout makes the release fail fast in place of queueing chat reads behind a long transaction.
-- No row, column, index, grant or row security changes. Reverse: down.sql.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "community_messages" DROP CONSTRAINT IF EXISTS "community_messages_scope_shape_check";
ALTER TABLE "community_messages" ADD CONSTRAINT "community_messages_scope_shape_check" CHECK (
    (
        "scope" = 'cohort'
        AND "dm_key" IS NULL
        AND (
            "cohort_id" IS NOT NULL
            OR (
                "plan_context_type" IS NOT NULL
                AND "plan_context_type" IN ('community_post_comment', 'community_challenge_comment', 'community_challenge_optin')
                AND "plan_context_id" IS NOT NULL
            )
        )
    ) IS TRUE
    OR ("scope" = 'dm' AND "cohort_id" IS NULL AND "dm_key" IS NOT NULL) IS TRUE
);

COMMIT;
