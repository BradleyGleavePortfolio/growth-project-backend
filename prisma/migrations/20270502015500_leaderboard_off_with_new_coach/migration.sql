-- LEADERBOARD-PRIVATE-BE: sharing on the leaderboard starts off with a new
-- coach. A client shares with one coach's clients; with another coach they
-- share again when they say so. The chosen name is kept, and
-- leaderboard_name_kept says so: a start without a name does not clear it.
-- And a block made from the board keeps the key of the row and the name it
-- showed ("UserBlock"."board_key", "board_name"). Without "board_name" it is
-- one by the user id.
--
-- Done by a trigger, not by each caller, as coach_joined_at is
-- (20270502007500), so every way a coach changes does it, today's and any
-- added later: given to another coach, left, joined, coach account closed.
--   * coach_id written with the same value, or not written: nothing.
--   * left for nobody and back to the same coach in one transaction: sharing
--     is as it was. app.board_sharer_left, a setting that ends with the
--     transaction, names who left sharing, which coach, and "*" for a name that
--     was kept already; no row holds it.
--   * any other change of coach_id: show_on_leaderboard goes off, also when
--     the same write sets it.
-- The function only compares and assigns text, so it has nothing to fail on.
--
-- Three columns, no row rewritten: two are empty, the third has a constant
-- default. No grant, and row security on "User" and "UserBlock" is unchanged:
-- only the blocker reads the row of a block.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "UserBlock" ADD COLUMN "board_key" TEXT, ADD COLUMN "board_name" TEXT;
ALTER TABLE "User" ADD COLUMN "leaderboard_name_kept" BOOLEAN NOT NULL DEFAULT false;

CREATE FUNCTION app.leaderboard_off_with_new_coach()
RETURNS trigger
LANGUAGE plpgsql
SET search_path = ''
AS $$
DECLARE
  sharers text := coalesce(current_setting('app.board_sharer_left', true), '');
  back text := '[' || NEW."id" || '>' || coalesce(NEW."coach_id", '');
  own_name boolean := strpos(sharers, back || ']') > 0;
BEGIN
  IF NEW."coach_id" IS NULL AND OLD."show_on_leaderboard" THEN
    PERFORM set_config('app.board_sharer_left', sharers || '[' || OLD."id" || '>' || OLD."coach_id"
      || CASE WHEN OLD."leaderboard_name_kept" THEN '*' ELSE '' END || ']', true);
  END IF;
  NEW."show_on_leaderboard" := own_name OR strpos(sharers, back || '*]') > 0;
  NEW."leaderboard_name_kept" := NEW."leaderboard_display_name" IS NOT NULL AND NOT own_name;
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
