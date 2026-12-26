-- Reverse of 20270502014000_recipe_library. The library goes with its columns: first its bookmarks (their key
-- refuses otherwise), then its recipes (a meal that links one keeps standing, its own key empties the link).
-- Recipes persons wrote, their bookmarks and their links stay untouched. The function comes back as
-- 20270502011100 wrote it.
BEGIN;
SET LOCAL lock_timeout = '5s';
SET LOCAL statement_timeout = '30s';

DELETE FROM "SavedRecipe"
 USING "Recipe" r
 WHERE r."id" = "SavedRecipe"."recipe_id" AND r."library_key" IS NOT NULL;
DELETE FROM "Recipe" WHERE "library_key" IS NOT NULL;

ALTER TABLE "Recipe"
  DROP CONSTRAINT IF EXISTS "Recipe_library_allergens",
  DROP CONSTRAINT IF EXISTS "Recipe_creator_or_library";
DROP INDEX IF EXISTS "Recipe_library_key_key";
ALTER TABLE "Recipe"
  DROP COLUMN IF EXISTS "source_name",
  DROP COLUMN IF EXISTS "allergens_may_contain",
  DROP COLUMN IF EXISTS "fiber",
  DROP COLUMN IF EXISTS "library_key";
ALTER TABLE "Recipe" ALTER COLUMN "created_by_id" SET NOT NULL;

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
    OR EXISTS (SELECT 1 FROM public."Recipe" r WHERE r."id" = p_recipe AND r."created_by_id" = p_coach)
  )
$$;
COMMENT ON FUNCTION app.meal_template_links_ok(text, text, text[], text) IS
  '20270502011100 (FIX-1221): true when every swap is a live template of the coach (not the row itself) and the recipe is the coach''s own, or the row already stores it under that coach.';
REVOKE ALL ON FUNCTION app.meal_template_links_ok(text, text, text[], text) FROM PUBLIC;
GRANT EXECUTE ON FUNCTION app.meal_template_links_ok(text, text, text[], text) TO authenticated, service_role;

COMMIT;
