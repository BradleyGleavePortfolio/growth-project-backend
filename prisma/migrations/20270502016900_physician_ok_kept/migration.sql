-- OK-KEPT: when the client said that their physician's OK is there, beside the health answers that ask for it.
-- It is the client's own word: nobody checked it.
-- A new column, empty for every row there is: no row is rewritten and no app has to send it. Row security on the table is
-- unchanged: the client writes the own row, the client's current coach reads it. It goes with the row when the account does.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "ClientOnboardingIntake" ADD COLUMN "physician_ok_at" TIMESTAMP(3);

COMMIT;
