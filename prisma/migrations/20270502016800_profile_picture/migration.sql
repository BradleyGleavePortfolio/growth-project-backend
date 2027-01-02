-- PROFILE-PICTURE: a person's own picture.
--   "UserProfile"."picture_key"            where the file is; empty: none, and the apps show the initials
--   "UserProfile"."picture_in_community"   the person's choice that other members of their community see it; off until chosen
-- New columns, empty and off for every row there is: no row is rewritten and no app has to send them. Row security on the
-- table is unchanged.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "UserProfile"
  ADD COLUMN "picture_key" TEXT,
  ADD COLUMN "picture_in_community" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
