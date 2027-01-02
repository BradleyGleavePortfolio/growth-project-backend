-- QUICK-ADD: a food typed by hand may leave its carbs and its fat out. Not known is stored as NULL, never as 0.
-- Two columns of "FoodItem" stop being required. No row is read or rewritten, every stored number stays, and the row rules
-- are unchanged. Calories and protein stay required.
-- A server version from before this migration cannot read a food with a NULL here: run down.sql before going back to one.

BEGIN;
SET LOCAL lock_timeout = '5s';

ALTER TABLE "FoodItem"
  ALTER COLUMN "carbs_g" DROP NOT NULL,
  ALTER COLUMN "fat_g" DROP NOT NULL;

COMMIT;
