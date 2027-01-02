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
import { isBought, readIngredientLine } from '../common/ingredient-line';

export interface AggregatedIngredient {
  /** What to buy, with its size where one is known: "diced tomatoes, 28 oz". */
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
    // The rows that took spoons and cups together, and whether a line of theirs said cups.
    const mixed = new Map<AggregatedIngredient, boolean>();

    for (const recipe of recipes) {
      for (const rawIngredient of recipe.ingredients) {
        const line = readIngredientLine(rawIngredient);
        const name = line.name.toLowerCase();
        if (!isBought(name)) continue;
        // A line without an amount counts as one.
        const quantity = line.quantity ?? 1;
        // A 28 oz can is not a 14.5 oz can: the row says the size, and only equal sizes are added.
        const toBuy = line.size === null ? line.name : `${line.name}, ${line.size}`;
        const tsp = TSP_IN.get(line.unit);
        const kind = tsp ? 'tsp' : line.unit;
        const keyOf = (n: string) => JSON.stringify([n, kind, line.size?.toLowerCase()]);
        const sameThing = line.unit === '' ? [name, ...oneAndMany(name)] : [name];
        const existing = sameThing.map((n) => ingredientMap.get(keyOf(n))).find(Boolean);

        if (existing) {
          if (existing.unit === line.unit) existing.quantity += quantity;
          else {
            const cups = mixed.get(existing) || [existing.unit, line.unit].includes('cup');
            mixed.set(existing, cups);
            existing.quantity += (quantity * (tsp ?? 1)) / (TSP_IN.get(existing.unit) ?? 1);
          }
          // "eggs", whichever of "egg" and "eggs" came first.
          if (toBuy.length > existing.name.length) existing.name = toBuy;
          if (!existing.recipe_ids.includes(recipe.id)) existing.recipe_ids.push(recipe.id);
        }
        // One row may stand under two names, "egg" and "eggs"; the answer lists it once.
        ingredientMap.set(
          keyOf(name),
          existing ?? { name: toBuy, quantity, unit: line.unit, recipe_ids: [recipe.id] },
        );
      }
    }

    for (const [row, cups] of mixed) {
      Object.assign(row, inOneUnit(row.quantity * (TSP_IN.get(row.unit) ?? 1), cups));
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
      aggregated_ingredients: [...new Set(ingredientMap.values())],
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
          { library_key: { not: null }, is_public: true, tags: { has: 'meal-prep' } }, // offered ones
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

/** How many teaspoons are in it. */
const TSP_IN = new Map([
  ['tsp', 1],
  ['tbsp', 3],
  ['cup', 48],
]);

/**
 * A sum of spoons and cups as the phone's shopping list says it (volumeToBuy in its grocery/amounts.ts), so that both
 * pages say one amount: cups from 1/4 cup on where a line said cups, else from 1/2 cup on, up to the next quarter;
 * under that tablespoons, up to the next half. The list leaves out what is under one tablespoon; here it is teaspoons.
 */
function inOneUnit(tsp: number, cups: boolean): Pick<AggregatedIngredient, 'quantity' | 'unit'> {
  const up = (q: number, step: number) => Math.ceil(q / step - 1e-4) * step;
  if (tsp >= (cups ? 12 : 24) - 1e-4) return { quantity: up(tsp / 48, 1 / 4), unit: 'cup' };
  if (tsp >= 3 - 1e-4) return { quantity: up(tsp / 3, 1 / 2), unit: 'tbsp' };
  return { quantity: up(tsp, 1 / 4), unit: 'tsp' };
}

/** The same name for one and for many: "egg" and "eggs", "potato" and "potatoes". No other guess. */
function oneAndMany(name: string): string[] {
  return [`${name}s`, `${name}es`, name.replace(/s$/, ''), name.replace(/es$/, '')];
}
