-- 20270502012400_community_public_space_invites (COMMUNITY-PUBLIC-SPACES-BE; 203-D62, #203-E124): a public space
-- takes people in by link.
--
-- community_space_invites: one live link per space (the space's id is the key). Reset replaces the token in place,
-- so the old token has no row any more and every join with it answers like an unknown token. The token is 22
-- base64url characters (16 random bytes, 128 bits).
-- community_space_invite_joins: one row each time the link brought someone in (a new row in the space, or a
-- removed or invited row made active); "{n} people joined from this link" counts the distinct people since the
-- current link was made.
-- A space that stops taking people by link (no longer public, not active, archived, or a section heading) loses
-- its link in the same statement (trigger community_cohorts_invite_follows_space), whatever path changed it, so an
-- old link never comes back when the space turns public again: the coach makes a new one.
-- Row security, forced on both: the space's coach reads its link (app.is_community_workspace_coach, the
-- community_cohort_packages rule); a person reads their own join rows and the coach the rows of his spaces.
-- Nobody writes either table through row security: only the server (service role) does.
-- Additive and forward-only. Reverse: down.sql. Live proof: test/rls/community-public-invites-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "community_space_invites" (
    "cohort_id" UUID NOT NULL,
    "token" VARCHAR(32) NOT NULL,
    "created_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_space_invites_pkey" PRIMARY KEY ("cohort_id")
);

CREATE UNIQUE INDEX "community_space_invites_token_key" ON "community_space_invites"("token");

ALTER TABLE "community_space_invites" ADD CONSTRAINT "community_space_invites_cohort_id_fkey" FOREIGN KEY ("cohort_id") REFERENCES "community_cohorts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "community_space_invites" ADD CONSTRAINT "community_space_invites_token_check"
  CHECK ("token" ~ '^[A-Za-z0-9_-]{22}$');

CREATE TABLE "community_space_invite_joins" (
    "cohort_id" UUID NOT NULL,
    "user_id" TEXT NOT NULL,
    "joined_at" TIMESTAMPTZ(6) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "community_space_invite_joins_pkey" PRIMARY KEY ("cohort_id","user_id","joined_at")
);

CREATE INDEX "community_space_invite_joins_cohort_id_joined_at_idx" ON "community_space_invite_joins"("cohort_id", "joined_at");
CREATE INDEX "community_space_invite_joins_user_id_idx" ON "community_space_invite_joins"("user_id");

ALTER TABLE "community_space_invite_joins" ADD CONSTRAINT "community_space_invite_joins_cohort_id_fkey" FOREIGN KEY ("cohort_id") REFERENCES "community_cohorts"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "community_space_invite_joins" ADD CONSTRAINT "community_space_invite_joins_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "community_space_invites" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "community_space_invites" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "community_space_invites" FROM anon;
ALTER TABLE "community_space_invite_joins" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "community_space_invite_joins" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "community_space_invite_joins" FROM anon;

CREATE POLICY "community_space_invites_coach_select" ON "community_space_invites" FOR SELECT TO public
  USING (EXISTS (SELECT 1 FROM "community_cohorts" c WHERE c."id" = "cohort_id" AND app.is_community_workspace_coach(c."workspace_id")));
CREATE POLICY "community_space_invite_joins_own_select" ON "community_space_invite_joins" FOR SELECT TO public
  USING ("user_id" = app.current_user_id());
CREATE POLICY "community_space_invite_joins_coach_select" ON "community_space_invite_joins" FOR SELECT TO public
  USING (EXISTS (SELECT 1 FROM "community_cohorts" c WHERE c."id" = "cohort_id" AND app.is_community_workspace_coach(c."workspace_id")));
COMMENT ON POLICY "community_space_invites_coach_select" ON "community_space_invites" IS
  '20270502012400: only the space''s coach reads its link; the server alone writes it.';
COMMENT ON POLICY "community_space_invite_joins_own_select" ON "community_space_invite_joins" IS
  '20270502012400: a person reads only their own join rows; the server alone writes them.';
COMMENT ON POLICY "community_space_invite_joins_coach_select" ON "community_space_invite_joins" IS
  '20270502012400: the space''s coach reads who joined his space by link.';
COMMENT ON TABLE "community_space_invites" IS
  '20270502012400: the one live invite link of a public space; reset replaces the token, so the old link answers 404.';
COMMENT ON TABLE "community_space_invite_joins" IS
  '20270502012400: each time a space''s link brought a person in; counted per link since its created_at.';

CREATE OR REPLACE FUNCTION public.community_space_invite_follows_space()
RETURNS trigger
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = pg_catalog, public, pg_temp
AS $function$
BEGIN
  DELETE FROM public."community_space_invites" i WHERE i."cohort_id" = NEW."id";
  RETURN NULL;
END
$function$;

REVOKE ALL ON FUNCTION public.community_space_invite_follows_space() FROM PUBLIC, anon, authenticated;

COMMENT ON FUNCTION public.community_space_invite_follows_space() IS
  '20270502012400: a space that no longer takes people by link (not public, not active, archived, a section) loses its link.';

CREATE TRIGGER "community_cohorts_invite_follows_space"
  AFTER UPDATE OF "visibility", "status", "archived_at", "kind" ON "community_cohorts"
  FOR EACH ROW
  WHEN (NOT (NEW."visibility" = 'public' AND NEW."status" = 'active' AND NEW."archived_at" IS NULL AND NEW."kind" <> 'section'))
  EXECUTE FUNCTION public.community_space_invite_follows_space();

COMMIT;
