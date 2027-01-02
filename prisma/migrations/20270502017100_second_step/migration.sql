-- TWO-STEP-BE: "User"."second_step_on" says that this person is asked for the six digits at sign-in. The step itself is held
-- by the sign-in service; only the server writes this column, from what that service says. False for everybody there is: no
-- row is rewritten and no app has to send it. Row security on "User" is unchanged, and a signed-in person cannot write the
-- column (UPDATE is granted by column since 20270502000000).

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "User" ADD COLUMN "second_step_on" BOOLEAN NOT NULL DEFAULT false;

COMMIT;
