import { Injectable } from '@nestjs/common';
import { readIngredientLine } from '../common/ingredient-line';
import { PrismaService } from '../prisma.service';
import { CreateRecipeDto } from './recipes.dto';
import {
  RECIPE_LIST_LIMIT,
  RecipeViewer,
  assertNoRecipeImageUrl,
  canShareRecipes,
  hiddenForAllergens,
  offeredRecipesWhere,
  recipeHiddenForAllergens,
  recipeNotFound,
  recipeSharingCoachOnly,
  toRecipeView,
  visibleRecipesWhere,
} from './recipe-access';
import {
  AllergenCode,
  RECIPE_ALLERGENS,
  canonicalAllergens,
  loadViewerAllergens,
} from './allergens';

/** GET /recipes/allergens: the one allergen list and the viewer's saved allergens. */
export interface RecipeAllergenGuide {
  allergens: Array<{ code: AllergenCode; label: string }>;
  /** Shared and library recipes declaring any of these are hidden from this viewer. */
  your_allergens: AllergenCode[];
}

/**
 * Recipes: the app's own library for everyone; a person's recipe private by
 * default, shared only inside a coach's own client roster.
 * The access policy (who sees what, the photo rule, the allergen rule, the
 * error codes) lives in ./recipe-access.ts and ./allergens.ts; this service
 * only applies it. Every read loads the viewer's saved allergens itself, so
 * no caller can forget the allergen rule.
 */
@Injectable()
export class RecipesService {
  constructor(private prisma: PrismaService) {}

  /**
   * GET /recipes: the viewer's own recipes, the ones their coach shares and the
   * library offers, minus shared and library ones that declare an allergen saved
   * on the viewer's profile. Persons' recipes come first, newest first, then the
   * library by its key.
   */
  async list(viewer: RecipeViewer) {
    const avoid = await loadViewerAllergens(this.prisma, viewer.id);
    const recipes = await this.prisma.recipe.findMany({
      where: offeredRecipesWhere(viewer, avoid),
      orderBy: [
        { library_key: { sort: 'asc', nulls: 'first' } },
        { created_at: 'desc' },
        { id: 'asc' }, // two of one moment: the same order on every read
      ],
      take: RECIPE_LIST_LIMIT,
      include: { _count: { select: { saved_by: true } } },
    });
    return recipes.map(toRecipeView);
  }

  /**
   * GET /recipes/:id. 404 RECIPE_NOT_FOUND when missing or not visible;
   * 404 RECIPE_HIDDEN_FOR_ALLERGENS when it declares one of the viewer's allergens.
   * `ingredient_lines` is `ingredients` read into parts, one for each line in the
   * same order; it is worked out here, never stored, and in no other answer.
   */
  async getById(recipeId: string, viewer: RecipeViewer) {
    const avoid = await loadViewerAllergens(this.prisma, viewer.id);
    const recipe = await this.prisma.recipe.findFirst({
      where: { AND: [{ id: recipeId }, visibleRecipesWhere(viewer)] },
      include: {
        _count: { select: { saved_by: true } },
        saved_by: { where: { user_id: viewer.id }, select: { id: true } },
      },
    });
    if (!recipe) throw recipeNotFound();
    if (hiddenForAllergens(recipe, viewer, avoid)) throw recipeHiddenForAllergens();
    const { saved_by, ...rest } = recipe;
    return {
      ...toRecipeView(rest),
      isSaved: saved_by.length > 0,
      ingredient_lines: rest.ingredients.map((line) => readIngredientLine(line)),
    };
  }

  /**
   * POST /recipes. Private unless a coach (or the owner account) asks to share
   * it with their own clients. A client asking to share gets 403
   * RECIPE_SHARING_COACH_ONLY; any photo link gets 400
   * RECIPE_IMAGE_URL_NOT_ALLOWED. Nothing is written on refusal. Allergens
   * are what the author declares: `allergensDeclared: true` confirms the list
   * is complete (an empty list then means none of the listed allergens);
   * without it the recipe is stored as undeclared.
   */
  async create(viewer: RecipeViewer, data: CreateRecipeDto) {
    const share = data.isPublic === true;
    if (share && !canShareRecipes(viewer)) throw recipeSharingCoachOnly();
    assertNoRecipeImageUrl(data.imageUrl);

    const recipe = await this.prisma.recipe.create({
      data: {
        title: data.title,
        description: data.description ?? null,
        image_url: null,
        prep_time_min: data.prepTimeMin,
        cook_time_min: data.cookTimeMin,
        servings: data.servings,
        calories: data.calories,
        protein: data.protein,
        carbs: data.carbs,
        fat: data.fat,
        ingredients: data.ingredients,
        instructions: data.instructions,
        tags: data.tags,
        allergens: canonicalAllergens(data.allergens),
        allergens_declared: data.allergensDeclared === true,
        is_public: share,
        created_by_id: viewer.id,
      },
    });
    return toRecipeView(recipe);
  }

  /** POST /recipes/:id/save. Only a recipe the viewer can see can be saved. */
  async saveRecipe(recipeId: string, viewer: RecipeViewer) {
    const avoid = await loadViewerAllergens(this.prisma, viewer.id);
    const recipe = await this.prisma.recipe.findFirst({
      where: { AND: [{ id: recipeId }, visibleRecipesWhere(viewer)] },
      select: { id: true, created_by_id: true, allergens: true },
    });
    if (!recipe) throw recipeNotFound();
    if (hiddenForAllergens(recipe, viewer, avoid)) throw recipeHiddenForAllergens();
    // Upsert to avoid duplicate saves.
    return this.prisma.savedRecipe.upsert({
      where: { user_id_recipe_id: { user_id: viewer.id, recipe_id: recipe.id } },
      create: { user_id: viewer.id, recipe_id: recipe.id },
      update: {},
    });
  }

  /**
   * DELETE /recipes/:id/save. Always allowed for the viewer's own bookmark,
   * even when the recipe is no longer visible (for example after a coach
   * change), so a client can always clear their own saved list.
   */
  async unsaveRecipe(recipeId: string, viewer: RecipeViewer) {
    const existing = await this.prisma.savedRecipe.findUnique({
      where: { user_id_recipe_id: { user_id: viewer.id, recipe_id: recipeId } },
    });
    if (!existing) return { removed: false };
    await this.prisma.savedRecipe.delete({
      where: { id: existing.id },
    });
    return { removed: true };
  }

  /** GET /recipes/saved: saved recipes the viewer can still see (the allergen rule included). */
  async listSaved(viewer: RecipeViewer) {
    const avoid = await loadViewerAllergens(this.prisma, viewer.id);
    const saved = await this.prisma.savedRecipe.findMany({
      where: { user_id: viewer.id, recipe: visibleRecipesWhere(viewer, avoid) },
      include: { recipe: { include: { _count: { select: { saved_by: true } } } } },
      orderBy: [{ saved_at: 'desc' }, { recipe_id: 'asc' }],
      take: RECIPE_LIST_LIMIT,
    });
    return saved.map((s) => toRecipeView(s.recipe));
  }

  /** GET /recipes/allergens: the allergens an author can declare and the ones that hide recipes for this viewer. */
  async allergenGuide(viewer: RecipeViewer): Promise<RecipeAllergenGuide> {
    return {
      allergens: RECIPE_ALLERGENS.map((a) => ({ code: a.code, label: a.label })),
      your_allergens: await loadViewerAllergens(this.prisma, viewer.id),
    };
  }
}
