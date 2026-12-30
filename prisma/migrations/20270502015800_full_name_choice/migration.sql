-- NAMES-OPT-IN: a client's one answer to "Show my full name" (PUT /community/me/full-name). Off for everybody, old
-- accounts too: no row is rewritten, and an empty answer is a no.
--
-- "full_name_coach_id" is the coach whose other clients the answer is about, as plain text and no foreign key: the
-- answer counts only while it is that coach's space that is read (fullNamesFor), so with another coach it is off and
-- asked again, without a trigger. Row security on "User" is unchanged: a client reads their own row and their coach's.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "User"
  ADD COLUMN "full_name_shown" BOOLEAN NOT NULL DEFAULT false,
  ADD COLUMN "full_name_coach_id" TEXT;

COMMIT;
