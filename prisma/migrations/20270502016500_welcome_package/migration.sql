-- START-SELF-BE: the one free package a coach gives to everyone who joins without paying (CoachPackage."welcome").
-- Off for every package there is: no coach has chosen yet, and no row is rewritten (a constant default).
-- At most one per coach, by a partial unique index, which Prisma cannot express. Row security on "CoachPackage" is
-- unchanged. Reverse: down.sql. Live proof: test/rls/start-self-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "CoachPackage" ADD COLUMN "welcome" BOOLEAN NOT NULL DEFAULT false;
CREATE UNIQUE INDEX "CoachPackage_one_welcome_per_coach" ON "CoachPackage" ("coach_id") WHERE "welcome";

COMMIT;
