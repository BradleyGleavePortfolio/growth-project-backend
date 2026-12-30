/**
 * What a saved diet leaves out of the Prep guide's suggestions (RECIPES-BE).
 *
 * A diet is saved in two places on a profile: `dietary_restrictions` (the app's
 * chips and the consultation's words) and `dietary_pattern`. Words are compared
 * as allergens are (fold in ./allergens.ts). Library recipes carry the tags
 * read here. This cuts the suggestions alone: GET /recipes is not cut by a diet
 * (the app does that and can show all), and an allergy is not a diet: it is
 * held by visibleRecipesWhere on every read. Any other word changes nothing.
 */
import type { Prisma } from '@prisma/client';
import { fold } from './allergens';

/** The strictest first: a recipe with a stricter tag has the ones after it too. */
const DIET_TAGS = ['vegan', 'vegetarian', 'pescatarian'] as const;

const KOSHER = ['kosher only', 'kosher'];
const NO_PORK = ['no pork', 'pork', 'halal only', 'halal', ...KOSHER];

/** The clauses a recipe must all meet to fit the saved diet; none when nothing is saved. */
export function dietRecipesWhere(
  profile: {
    dietary_restrictions: readonly unknown[] | null;
    dietary_pattern: string | null;
  } | null,
): Prisma.RecipeWhereInput[] {
  const saved = new Set(
    [...(profile?.dietary_restrictions ?? []), profile?.dietary_pattern].flatMap((word) =>
      typeof word === 'string' ? [fold(word)] : [],
    ),
  );
  const has = (words: readonly string[]) => words.some((word) => saved.has(word));

  const fits: Prisma.RecipeWhereInput[] = [];
  const diet = DIET_TAGS.find((tag) => saved.has(tag));
  if (diet) fits.push({ tags: { has: diet } });
  if (has(NO_PORK)) fits.push({ NOT: { tags: { has: 'has-pork' } } });
  if (has(KOSHER)) {
    fits.push({ NOT: { allergens: { has: 'shellfish' } } });
    // No meat with dairy: without meat, or without dairy, or only a brand may add the dairy.
    fits.push({
      OR: [
        { tags: { has: 'pescatarian' } },
        { NOT: { allergens: { has: 'dairy' } } },
        { allergens_may_contain: { has: 'dairy' } },
      ],
    });
  }
  if (has(['no beef'])) fits.push({ NOT: { tags: { has: 'has-beef' } } });
  return fits;
}
