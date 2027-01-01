/**
 * Recipe access policy (B-RECIPES, Opus C-625-1 on #625; RECIPES-BE).
 *
 * There are two kinds of recipe. A LIBRARY recipe belongs to the app
 * (`library_key` set, no creator); a PERSON'S recipe has a creator
 * (`created_by_id` set, no key). Never both, never neither (the table's CHECK).
 * A recipe is visible to:
 *   1. its creator, always (a client's or coach's own recipes are private to
 *      them by default);
 *   2. the creator coach's own clients, only when the creator is a coach or the
 *      owner account AND the recipe is shared (`is_public = true`). Here
 *      "shared" means "shared with my own clients", nothing wider. A client's
 *      recipe is never visible to anyone else, whatever its `is_public` value;
 *   3. everyone signed in, when it is a library recipe (owner, 12-23; before
 *      that v1.0 had no platform-wide recipes). Always asked by `library_key`,
 *      never as "has no creator".
 *
 * A library recipe that left the file is WITHDRAWN: the loader
 * (scripts/recipes/load.ts) sets its `is_public` to false and keeps the row.
 * It is offered no longer: not in the list, not in the suggestions of the Prep
 * guide, not for a new link of a coach's meal and not for a plan Roman puts
 * together (offeredRecipesWhere, linkableRecipesWhere). What points at it
 * already, a bookmark, a day or a plan, still opens it (visibleRecipesWhere).
 *
 * Tenancy is read fresh on every request from the viewer's `User.coach_id`
 * (JwtAuthGuard loads the User row per request), so a client who leaves a
 * coach stops seeing that coach's recipes immediately, including ones they
 * saved earlier.
 *
 * Recipe photos: TGP has no recipe-photo upload storage, so the API accepts no
 * image link on create and serves `image_url: null` on every read. Rows written
 * before this policy (any link, any host) are never sent to an app.
 *
 * Allergens (CF-ALLERGY-128): a recipe the viewer's coach shares, or one of the
 * library, is hidden from the viewer when its DECLARED allergens hold one saved
 * on the viewer's profile (src/recipes/allergens.ts). A library recipe declares
 * what it contains and what a store brand of its foods may contain
 * (`allergens_may_contain` is always a part of `allergens`; the table's CHECK
 * "Recipe_library_allergens" refuses any other row), so one rule hides both.
 * The viewer's own recipes are never hidden. A person's recipe with no declared
 * allergens is shown (the app labels it as undeclared); recipe text is never
 * guessed into an allergen.
 *
 * Every function here is pure; RecipesService, PrepGuideService and
 * RealMealPlansService share them so the read paths cannot drift apart.
 */
import { BadRequestException, ForbiddenException, NotFoundException } from '@nestjs/common';
import type { Prisma, Role } from '@prisma/client';
import type { AllergenCode } from './allergens';

/** The fields of the authenticated User row this policy reads. */
export interface RecipeViewer {
  id: string;
  role: Role;
  coach_id: string | null;
}

/** Roles whose shared recipes reach their own clients. */
export const RECIPE_SHARER_ROLES: readonly Role[] = ['coach', 'owner'];

/**
 * Upper bound on any recipe list response (G15: bounded list sizes). The
 * library holds 509 and no screen of v1 writes a recipe, so nothing is
 * cut; a test says when the library comes within a hundred of it.
 */
export const RECIPE_LIST_LIMIT = 700;

export const RECIPE_ERROR_NOT_FOUND = 'RECIPE_NOT_FOUND';
export const RECIPE_ERROR_SHARING_COACH_ONLY = 'RECIPE_SHARING_COACH_ONLY';
export const RECIPE_ERROR_IMAGE_URL_NOT_ALLOWED = 'RECIPE_IMAGE_URL_NOT_ALLOWED';
export const RECIPE_ERROR_HIDDEN_FOR_ALLERGENS = 'RECIPE_HIDDEN_FOR_ALLERGENS';

export const RECIPE_ERROR_MESSAGES = {
  [RECIPE_ERROR_NOT_FOUND]:
    'We could not find this recipe. It may have been removed, or it is no longer shared with you. Go back to your recipes to see the ones you can open.',
  [RECIPE_ERROR_SHARING_COACH_ONLY]:
    'Only coaches can share recipes, and only with their own clients. Turn sharing off to save this recipe for yourself.',
  [RECIPE_ERROR_IMAGE_URL_NOT_ALLOWED]:
    'Recipe photos from web links are not supported. Remove the photo link and save the recipe again.',
  [RECIPE_ERROR_HIDDEN_FOR_ALLERGENS]:
    'This recipe is hidden because it lists an allergen saved on your profile. Go back to your recipes to see the ones you can open.',
} as const;

type RecipeErrorCode = keyof typeof RECIPE_ERROR_MESSAGES;

/**
 * Error body carrying the stable machine code twice: `code` (read by the
 * global HttpExceptionFilter into the envelope's `code`) and `error` (the
 * S-ERRORS target shape `{ error: STABLE_CODE, message }`).
 */
function body(code: RecipeErrorCode): {
  code: RecipeErrorCode;
  error: RecipeErrorCode;
  message: string;
} {
  return { code, error: code, message: RECIPE_ERROR_MESSAGES[code] };
}

/**
 * 404 for both "does not exist" and "exists but not visible to you", so the
 * API is not an existence oracle for other users' recipe ids.
 */
export function recipeNotFound(): NotFoundException {
  return new NotFoundException(body(RECIPE_ERROR_NOT_FOUND));
}

export function recipeSharingCoachOnly(): ForbiddenException {
  return new ForbiddenException(body(RECIPE_ERROR_SHARING_COACH_ONLY));
}

export function recipeImageUrlNotAllowed(): BadRequestException {
  return new BadRequestException(body(RECIPE_ERROR_IMAGE_URL_NOT_ALLOWED));
}

/** 404 with its own code: the recipe is visible by tenancy but declares one of the viewer's allergens. */
export function recipeHiddenForAllergens(): NotFoundException {
  return new NotFoundException(body(RECIPE_ERROR_HIDDEN_FOR_ALLERGENS));
}

/** True when this viewer may share recipes with their own clients. */
export function canShareRecipes(viewer: Pick<RecipeViewer, 'role'>): boolean {
  return RECIPE_SHARER_ROLES.includes(viewer.role);
}

/**
 * The single visibility predicate: what the viewer can open. Every recipe read
 * (list, detail, save, saved list, prep guide) filters through it; what is
 * offered asks offeredRecipesWhere. `avoid` is the viewer's saved
 * allergens (loadViewerAllergens): a shared or library recipe that declares any
 * of them is left out; the viewer's own recipes are not.
 */
export function visibleRecipesWhere(
  viewer: RecipeViewer,
  avoid: readonly AllergenCode[] = [],
): Prisma.RecipeWhereInput {
  const visible: Prisma.RecipeWhereInput[] = [{ created_by_id: viewer.id }];
  if (viewer.coach_id && viewer.coach_id !== viewer.id) {
    const shared: Prisma.RecipeWhereInput = {
      is_public: true,
      created_by_id: viewer.coach_id,
      created_by: { role: { in: [...RECIPE_SHARER_ROLES] }, deleted_at: null },
    };
    if (avoid.length > 0) shared.NOT = { allergens: { hasSome: [...avoid] } };
    visible.push(shared);
  }
  const library: Prisma.RecipeWhereInput = { library_key: { not: null } };
  if (avoid.length > 0) library.NOT = { allergens: { hasSome: [...avoid] } };
  visible.push(library);
  return { OR: visible };
}

/** What the viewer is offered: all that is visible, without a library recipe that was withdrawn. */
export function offeredRecipesWhere(
  viewer: RecipeViewer,
  avoid: readonly AllergenCode[] = [],
): Prisma.RecipeWhereInput {
  const offered = { OR: [{ library_key: null }, { is_public: true }] };
  return { AND: [visibleRecipesWhere(viewer, avoid), offered] };
}

/**
 * The recipes a coach may link to a meal, and the ones Roman picks from: the
 * coach's own, or one the library offers.
 */
export function linkableRecipesWhere(coachId: string): Prisma.RecipeWhereInput {
  return { OR: [{ created_by_id: coachId }, { library_key: { not: null }, is_public: true }] };
}

/**
 * The recipes a coach's meal may hold already: one that was withdrawn stays.
 * app.meal_template_links_ok asks the same in the database.
 */
export function linkedRecipesWhere(coachId: string): Prisma.RecipeWhereInput {
  return { OR: [{ created_by_id: coachId }, { library_key: { not: null } }] };
}

/**
 * The same allergen rule for a recipe already read through
 * `visibleRecipesWhere(viewer)` (detail and save): true when it is not the
 * viewer's own recipe (a library recipe is nobody's own) and it declares one of
 * the viewer's allergens.
 */
export function hiddenForAllergens(
  recipe: { created_by_id: string | null; allergens: readonly string[] | null },
  viewer: Pick<RecipeViewer, 'id'>,
  avoid: readonly AllergenCode[],
): boolean {
  if (avoid.length === 0 || recipe.created_by_id === viewer.id) return false;
  const avoided = new Set<string>(avoid);
  return (recipe.allergens ?? []).some((code) => avoided.has(code));
}

/**
 * The one place a recipe leaves the API. `image_url` is always null: no
 * recipe photo storage exists, so no stored link is trusted (C-625-1). A
 * library recipe is never "shared", and how many other people saved it is
 * nobody's business.
 */
export function toRecipeView<
  T extends {
    image_url: string | null;
    library_key: string | null;
    is_public: boolean;
    _count?: { saved_by: number };
  },
>(recipe: T): T {
  const view = { ...recipe, image_url: null };
  if (recipe.library_key === null) return view;
  return { ...view, is_public: false, ...(recipe._count && { _count: { saved_by: 0 } }) };
}

/**
 * Create-time photo rule: absent, null or blank means "no photo"; any other
 * value is a link we cannot vouch for and is refused with a specific code.
 */
export function assertNoRecipeImageUrl(imageUrl: string | null | undefined): void {
  if (typeof imageUrl === 'string' && imageUrl.trim() !== '') {
    throw recipeImageUrlNotAllowed();
  }
}
