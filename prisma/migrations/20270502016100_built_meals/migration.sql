-- 20270502016100_built_meals (BOWL-SERVER): a meal a client built step by step from a restaurant chain's menu.
-- The line in the day stays an ordinary "LoggedFoodEntry" with a private "FoodItem" of the client; a row here says what
-- that food is made of (the picks, and each part with its numbers as they were that day), one row for each food. "usual"
-- marks the client's usual at a chain, at most one for each.
-- Row security, forced: a person reads only their own rows. No insert, update or delete policy: only the server's
-- service-role connection writes, and anon has no rights. A coach reads the food line as with every food, not this row.
-- Additive and forward-only: no row and no column of today changes. Reverse: down.sql.
-- Live proof: test/rls/built-meals-rls.spec.ts.

BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

CREATE TABLE "built_meals" (
    "id" TEXT NOT NULL,
    "user_id" TEXT NOT NULL,
    "food_item_id" TEXT NOT NULL,
    "chain" TEXT NOT NULL,
    "menu_version" TEXT NOT NULL,
    "same_as" TEXT NOT NULL,
    "start" TEXT NOT NULL,
    "count" INTEGER,
    "picks" JSONB NOT NULL,
    "parts" JSONB NOT NULL,
    "usual" BOOLEAN NOT NULL DEFAULT false,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "built_meals_pkey" PRIMARY KEY ("id")
);

CREATE UNIQUE INDEX "built_meals_food_item_id_key" ON "built_meals"("food_item_id");
CREATE UNIQUE INDEX "built_meals_user_id_same_as_key" ON "built_meals"("user_id", "same_as");
CREATE UNIQUE INDEX "built_meals_one_usual" ON "built_meals"("user_id", "chain") WHERE "usual";

ALTER TABLE "built_meals" ADD CONSTRAINT "built_meals_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "User"("id") ON DELETE CASCADE ON UPDATE CASCADE;
ALTER TABLE "built_meals" ADD CONSTRAINT "built_meals_food_item_id_fkey" FOREIGN KEY ("food_item_id") REFERENCES "FoodItem"("id") ON DELETE CASCADE ON UPDATE CASCADE;

ALTER TABLE "built_meals" ENABLE ROW LEVEL SECURITY;
ALTER TABLE "built_meals" FORCE ROW LEVEL SECURITY;
REVOKE ALL ON TABLE "built_meals" FROM anon;

CREATE POLICY "built_meals_own_select" ON "built_meals" FOR SELECT TO public
  USING ("user_id" = app.current_user_id());
COMMENT ON POLICY "built_meals_own_select" ON "built_meals" IS
  '20270502016100: a person reads only the meals they built themselves.';
COMMENT ON TABLE "built_meals" IS
  '20270502016100: what a meal built from a chain''s menu is made of, one row for each such food of a client; written only by the server.';

COMMIT;
