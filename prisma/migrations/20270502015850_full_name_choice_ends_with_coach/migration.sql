-- NAMES-SMALL-BE: a client's answer to "Show my full name" ends with every change of coach, to another one or to none.
-- A client who comes back, also to the same coach, is shown by the first name and asked again.
--
-- Done by a trigger, beside the one for sharing on the leaderboard (20270502015500), so every way a coach changes does
-- it: given to another coach, left, joined, coach account closed. The same coach written again, or another field:
-- nothing. It empties the two columns of 20270502015800 and has nothing to fail on. No row is rewritten here, no
-- grant, and row security on "User" is unchanged.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION app.full_name_choice_ends_with_coach()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
BEGIN
  NEW."full_name_shown" := false;
  NEW."full_name_coach_id" := NULL;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.full_name_choice_ends_with_coach() FROM PUBLIC;

CREATE TRIGGER "User_full_name_choice_ends_with_coach"
  BEFORE UPDATE OF "coach_id" ON "User"
  FOR EACH ROW
  WHEN (OLD."coach_id" IS DISTINCT FROM NEW."coach_id")
  EXECUTE FUNCTION app.full_name_choice_ends_with_coach();

COMMIT;
