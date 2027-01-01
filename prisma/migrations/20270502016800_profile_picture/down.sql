-- Down for 20270502016800_profile_picture. Everybody is shown by their initials again, and the choices are gone.
-- Deploy the server without them first. The files stay in the private bucket until their accounts are deleted.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "UserProfile"
  DROP COLUMN IF EXISTS "picture_in_community",
  DROP COLUMN IF EXISTS "picture_key";

COMMIT;
