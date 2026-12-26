-- RECIPES-BE (owner, 12-23, #203-E205): the app has recipes of its own. "Recipe" learns a second kind: a
-- library recipe has "library_key" ("tgp/three-bean-chili") and no creator; a person's recipe has a creator
-- and no key. The CHECK allows exactly one of the two. No row is written here: the recipes come with their
-- own loader.
--   * "allergens" of a library recipe holds what it contains AND what a normal store brand of its foods may
--     hold; "allergens_may_contain" is the second part alone, so that a screen can say "May contain".
--   * The app hides a recipe from a client by "allergens" alone. So the CHECK "Recipe_library_allergens" takes a
--     library recipe only when that list is there and declared, holds the whole "may contain" part and knows
--     only the nine codes of src/recipes/allergens.ts. A new code there needs a new CHECK. A person's recipe
--     is not touched by it.
--   * The foreign key to the creator stays as it is, ON DELETE RESTRICT: a person's recipe can never be left
--     without its creator (the CHECK would refuse it too).
--   * app.meal_template_links_ok lets a coach's meal link a library recipe beside the coach's own. Only its
--     last line and its comment change; arguments, rights and the two policies that call it stay.
-- Row rules unchanged: "Recipe" is server only (20270125000000: service_role alone, a restrictive deny for
-- anon and authenticated, no table grant for either), and a row rule covers every column of its row, so the
-- new columns and the new kind of row have no new reader and no new writer.
-- Lock-safe: the new columns are a catalog-only change (no table rewrite: none, or a constant default). NOT
-- NULL, the two CHECKs and the unique index each read the table once; it holds only recipes persons wrote, which
-- no screen can write yet. The short lock_timeout makes the deploy fail fast in place of queueing recipe
-- reads behind a long transaction. Reverse: down.sql.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

ALTER TABLE "Recipe"
  ADD COLUMN "library_key" TEXT,
  ADD COLUMN "fiber" DOUBLE PRECISION,
  ADD COLUMN "allergens_may_contain" TEXT[] DEFAULT ARRAY[]::TEXT[],
  ADD COLUMN "source_name" TEXT;

ALTER TABLE "Recipe"
  ALTER COLUMN "allergens_may_contain" SET NOT NULL,
  ALTER COLUMN "created_by_id" DROP NOT NULL,
  ADD CONSTRAINT "Recipe_creator_or_library" CHECK (("created_by_id" IS NULL) <> ("library_key" IS NULL)),
  ADD CONSTRAINT "Recipe_library_allergens" CHECK ("library_key" IS NULL OR (
    "allergens" IS NOT NULL AND "allergens_declared" AND "allergens_may_contain" <@ "allergens"
    AND "allergens" <@ ARRAY['peanuts','tree_nuts','dairy','eggs','fish','shellfish','soy','sesame','gluten']::text[]));

CREATE UNIQUE INDEX "Recipe_library_key_key" ON "Recipe"("library_key");

CREATE OR REPLACE FUNCTION app.meal_template_links_ok(p_id text, p_coach text, p_swaps text[], p_recipe text)
RETURNS boolean
LANGUAGE sql
STABLE
SECURITY DEFINER
SET search_path = ''
AS $$
  SELECT NOT EXISTS (
    SELECT 1 FROM unnest(coalesce(p_swaps, ARRAY[]::text[])) AS x
     WHERE NOT EXISTS (
             SELECT 1 FROM public."MealTemplate" o
              WHERE o."id" = p_id AND o."coach_id" = p_coach AND x = ANY (o."swap_template_ids"))
       AND (x IS NULL OR x = p_id OR NOT EXISTS (
             SELECT 1 FROM public."MealTemplate" t
              WHERE t."id" = x AND t."coach_id" = p_coach AND t."archived_at" IS NULL))
  ) AND (
    p_recipe IS NULL
    OR EXISTS (SELECT 1 FROM public."MealTemplate" o WHERE o."id" = p_id AND o."coach_id" = p_coach AND o."recipe_id" = p_recipe)
    OR EXISTS (SELECT 1 FROM public."Recipe" r WHERE r."id" = p_recipe AND (r."created_by_id" = p_coach OR r."library_key" IS NOT NULL))
  )
$$;
COMMENT ON FUNCTION app.meal_template_links_ok(text, text, text[], text) IS
  '20270502014000 (RECIPES-BE): true when every swap is a live template of the coach (not the row itself) and the recipe is the coach''s own or a library recipe, or the row already stores it under that coach.';
REVOKE ALL ON FUNCTION app.meal_template_links_ok(text, text, text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.meal_template_links_ok(text, text, text[], text) TO authenticated, service_role;

COMMIT;
