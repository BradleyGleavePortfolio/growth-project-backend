-- Reverse of 20270502012400_community_public_space_invites. Drops every link and every join record; the people who
-- joined keep their memberships.
BEGIN;
DROP TRIGGER IF EXISTS "community_cohorts_invite_follows_space" ON "community_cohorts";
DROP FUNCTION IF EXISTS public.community_space_invite_follows_space();
DROP TABLE IF EXISTS "community_space_invite_joins";
DROP TABLE IF EXISTS "community_space_invites";
COMMIT;
