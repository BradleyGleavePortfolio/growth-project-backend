import { Injectable } from '@nestjs/common';
import type { Recipe } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import {
  RECIPE_LIST_LIMIT,
  RecipeViewer,
  toRecipeView,
  visibleRecipesWhere,
} from '../recipes/recipe-access';
import { loadViewerAllergens } from '../recipes/allergens';
import { dietRecipesWhere } from '../recipes/diets';
import { canonicalIngredientUnit } from '../common/ls-base-unit';

export interface AggregatedIngredient {
  name: string;
  quantity: number;
  unit: string;
  recipe_ids: string[];
}

/**
 * Where the guide's recipes come from (RECIPES-BE): the viewer's bookmarks, the
 * newest recipes of persons ('library' is the word an earlier app knows), or a
 * few of the app's own to cook ahead.
 */
export type PrepGuideSource = 'saved' | 'library' | 'suggested';

export interface PrepGuideResult {
  source: PrepGuideSource;
  week_filter_applied: false;
  // Compatibility echo only: the guide is not filtered by week.
  week_start: string;
  recipes: Array<{
    id: string;
    title: string;
    image_url: string | null;
    prep_time_min: number;
    cook_time_min: number;
    servings: number;
    calories: number;
    protein: number;
    carbs: number;
    fat: number;
    tags: string[];
    /** Declared by the recipe author (CF-ALLERGY-128); see allergens_declared. */
    allergens: string[];
    allergens_declared: boolean;
    /** Set on a recipe of the app, null on a person's. */
    library_key: string | null;
    /** The part of `allergens` a store brand may hold ("May contain"); empty on a person's recipe. */
    allergens_may_contain: string[];
  }>;
  aggregated_ingredients: AggregatedIngredient[];
  prep_day_suggestions: string[];
}

@Injectable()
export class PrepGuideService {
  constructor(private prisma: PrismaService) {}

  async getWeeklyPrepGuide(viewer: RecipeViewer, weekStart: string): Promise<PrepGuideResult> {
    const { source, recipes } = await this.pickRecipes(viewer, weekStart);

    // Aggregate ingredients across all recipes.
    const ingredientMap = new Map<string, AggregatedIngredient>();

    for (const recipe of recipes) {
      for (const rawIngredient of recipe.ingredients) {
        // Parse "1 cup broccoli florets" or "2 tbsp olive oil" etc.
        const parsed = parseIngredient(rawIngredient);
        const key = JSON.stringify([parsed.name.toLowerCase(), parsed.unit]);
        const existing = ingredientMap.get(key);

        if (existing) {
          existing.quantity += parsed.quantity;
          if (!existing.recipe_ids.includes(recipe.id)) {
            existing.recipe_ids.push(recipe.id);
          }
        } else {
          ingredientMap.set(key, {
            name: parsed.name,
            quantity: parsed.quantity,
            unit: parsed.unit,
            recipe_ids: [recipe.id],
          });
        }
      }
    }

    return {
      source,
      week_filter_applied: false,
      week_start: weekStart,
      recipes: recipes.map(toRecipeView).map((r) => ({
        id: r.id,
        title: r.title,
        image_url: r.image_url,
        prep_time_min: r.prep_time_min,
        cook_time_min: r.cook_time_min,
        servings: r.servings,
        calories: r.calories,
        protein: r.protein,
        carbs: r.carbs,
        fat: r.fat,
        tags: r.tags,
        allergens: r.allergens,
        allergens_declared: r.allergens_declared,
        library_key: r.library_key,
        allergens_may_contain: r.allergens_may_contain,
      })),
      aggregated_ingredients: Array.from(ingredientMap.values()),
      // Neither recipe-library dates nor legacy plans specify prep days.
      prep_day_suggestions: [],
    };
  }

  /**
   * The first of three that is not empty. Each goes through visibleRecipesWhere
   * with the viewer's allergens, so a recipe that lists a saved one adds nothing
   * to the guide or its shopping list (CF-ALLERGY-128).
   */
  private async pickRecipes(
    viewer: RecipeViewer,
    weekStart: string,
  ): Promise<{ source: PrepGuideSource; recipes: Recipe[] }> {
    const visible = visibleRecipesWhere(viewer, await loadViewerAllergens(this.prisma, viewer.id));

    const saved = await this.prisma.savedRecipe.findMany({
      where: { user_id: viewer.id, recipe: visible },
      include: { recipe: true },
      orderBy: { saved_at: 'desc' },
      take: GUIDE_RECIPES,
    });
    if (saved.length > 0) return { source: 'saved', recipes: saved.map((s) => s.recipe) };

    const fromPersons = await this.prisma.recipe.findMany({
      where: { AND: [{ library_key: null }, visible] },
      orderBy: { created_at: 'desc' },
      take: GUIDE_RECIPES,
    });
    if (fromPersons.length > 0) return { source: 'library', recipes: fromPersons };

    // A diet cuts the suggestions alone: what is above, somebody chose.
    const profile = await this.prisma.userProfile.findUnique({
      where: { user_id: viewer.id },
      select: { dietary_restrictions: true, dietary_pattern: true },
    });
    const fitting = await this.prisma.recipe.findMany({
      where: {
        AND: [
          { library_key: { not: null }, tags: { has: 'meal-prep' } },
          visible,
          ...dietRecipesWhere(profile),
        ],
      },
      orderBy: { library_key: 'asc' },
      take: RECIPE_LIST_LIMIT,
    });
    if (fitting.length > 0) {
      return { source: 'suggested', recipes: threeOfTheWeek(fitting, weekStart) };
    }
    return { source: 'library', recipes: [] };
  }
}

/** At most this many recipes of the viewer's bookmarks, or of persons. */
const GUIDE_RECIPES = 6;
const WEEK_MS = 7 * 24 * 60 * 60 * 1000;

/**
 * Three of `fitting` (sorted by key) that stand a third of the list apart, so
 * never three kinds of chicken in a row; all of them when there are three or
 * fewer. The place moves on by one each week: the same week gives the same
 * three, and with six or more the next week gives three others. A `weekStart`
 * that is no date counts as week 0.
 */
function threeOfTheWeek<T>(fitting: readonly T[], weekStart: string): T[] {
  const n = fitting.length;
  if (n <= 3) return [...fitting];
  const week = Math.floor(Date.parse(weekStart) / WEEK_MS) || 0;
  const first = ((week % n) + n) % n;
  const apart = Math.floor(n / 3);
  return [0, 1, 2].map((k) => fitting[(first + k * apart) % n]);
}

// ─── Helper: simple ingredient parser ─────────────────────────────────────────
// Handles formats like:
//   "600g chicken breast, cubed"   → { quantity: 600, unit: 'g', name: 'chicken breast, cubed' }
//   "2 cups jasmine rice (dry)"    → { quantity: 2, unit: 'cup', name: 'jasmine rice (dry)' }
//   "1 tbsp olive oil"             → { quantity: 1, unit: 'tbsp', name: 'olive oil' }
//   "salt & pepper to taste"       → { quantity: 1, unit: '', name: 'salt & pepper to taste' }
export function parseIngredient(raw: string): { quantity: number; unit: string; name: string } {
  const trimmed = raw.trim();

  // Match "NUMBER UNIT NAME" patterns
  const match = trimmed.match(
    /^([\d./]+)\s*(g|grams?|kg|kilograms?|ml|millilit(?:er|re)s?|l|lit(?:er|re)s?|cups?|tbsp?|tablespoons?|tsp?|teaspoons?|oz|ounces?|lbs?|pounds?|pieces?|cloves?|cans?|slices?|stalks?)\.?\s+(.+)$/i,
  );

  if (match) {
    const quantityStr = match[1];
    const unit = canonicalIngredientUnit(match[2]);
    const name = match[3].split(',')[0].trim(); // strip trailing modifiers like ", cubed"

    // Handle fractions like "1/2"
    let quantity = 1;
    if (quantityStr.includes('/')) {
      const parts = quantityStr.split('/');
      quantity = parseFloat(parts[0]) / parseFloat(parts[1]);
    } else {
      quantity = parseFloat(quantityStr) || 1;
    }

    return { quantity, unit, name };
  }

  // Match "NUMBERunit NAME" (like "600g chicken")
  const compactMatch = trimmed.match(/^([\d.]+)(g|kg|ml|l|oz)\s+(.+)$/i);
  if (compactMatch) {
    return {
      quantity: parseFloat(compactMatch[1]) || 1,
      unit: canonicalIngredientUnit(compactMatch[2]),
      name: compactMatch[3].split(',')[0].trim(),
    };
  }

  // No number detected — return as-is
  return { quantity: 1, unit: '', name: trimmed.split(',')[0].trim() };
}
