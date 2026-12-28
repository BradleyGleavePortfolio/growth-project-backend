-- LEADERBOARD-PRIVATE-BE: sharing on the leaderboard starts off with a new
-- coach. A client shares with one coach's clients; with another coach they
-- share again when they say so. The chosen name is kept.
--
-- Done by a trigger, not by each caller, as coach_joined_at is
-- (20270502007500), so every way a coach changes does it, today's and any
-- added later: given to another coach, left, joined, coach account closed.
--   * coach_id written with the same value, or not written: nothing.
--   * left for nobody and back to the same coach in one transaction: sharing
--     is as it was. app.board_sharer_left, a setting that ends with the
--     transaction, names who left sharing and which coach; no row holds it.
--   * any other change of coach_id: show_on_leaderboard goes off, also when
--     the same write sets it.
-- The function only compares and assigns text, so it has nothing to fail on.
--
-- Changes no existing row, no table, no grant. Row security on "User" is
-- unchanged.

BEGIN;
SET LOCAL lock_timeout = '5s';

CREATE FUNCTION app.leaderboard_off_with_new_coach()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  sharers text := coalesce(current_setting('app.board_sharer_left', true), '');
BEGIN
  IF NEW."coach_id" IS NULL AND OLD."show_on_leaderboard" THEN
    PERFORM set_config('app.board_sharer_left',
      sharers || '[' || OLD."id" || '>' || OLD."coach_id" || ']', true);
  END IF;
  NEW."show_on_leaderboard" := NEW."coach_id" IS NOT NULL
    AND strpos(sharers, '[' || NEW."id" || '>' || NEW."coach_id" || ']') > 0;
  RETURN NEW;
END
$$;
REVOKE ALL ON FUNCTION app.leaderboard_off_with_new_coach() FROM PUBLIC;

CREATE TRIGGER "User_leaderboard_off_with_new_coach"
  BEFORE UPDATE OF "coach_id" ON "User"
  FOR EACH ROW
  WHEN (OLD."coach_id" IS DISTINCT FROM NEW."coach_id")
  EXECUTE FUNCTION app.leaderboard_off_with_new_coach();

COMMIT;
