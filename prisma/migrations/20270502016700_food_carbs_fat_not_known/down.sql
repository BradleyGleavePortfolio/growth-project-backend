-- Down for 20270502016700_food_carbs_fat_not_known. Both columns are required again, so a number that was not known becomes
-- 0, and nothing tells it from a real 0 afterwards. Run it before a server version from before this migration goes live.

BEGIN;
SET LOCAL lock_timeout = '5s';

UPDATE "FoodItem"
  SET "carbs_g" = COALESCE("carbs_g", 0), "fat_g" = COALESCE("fat_g", 0)
  WHERE "carbs_g" IS NULL OR "fat_g" IS NULL;

ALTER TABLE "FoodItem"
  ALTER COLUMN "carbs_g" SET NOT NULL,
  ALTER COLUMN "fat_g" SET NOT NULL;

COMMIT;
