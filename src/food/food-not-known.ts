/**
 * QUICK-ADD: a food typed by hand may leave its carbs and its fat out. They are stored as null ("not known"), never as 0.
 * A sum adds what is known and counts here the foods it has no number for, so that whoever reads it can say so.
 */
export interface FoodsWithoutNumber {
  carbs_g: number;
  fat_g: number;
}

/** Counts the food into the sum when one of its numbers is not known; a sum with every number known stays as it was. */
export function countNotKnown(
  sum: { foods_without_number?: FoodsWithoutNumber },
  food: { carbs_g: number | null; fat_g: number | null },
): void {
  if (food.carbs_g !== null && food.fat_g !== null) return;
  const n = (sum.foods_without_number ??= { carbs_g: 0, fat_g: 0 });
  if (food.carbs_g === null) n.carbs_g += 1;
  if (food.fat_g === null) n.fat_g += 1;
}

/** The same for a list of logged foods, to spread into what is read: nothing when every number is known. */
export function foodsWithoutNumber(
  entries: Iterable<{ food_item: { carbs_g: number | null; fat_g: number | null } }>,
): { foods_without_number?: FoodsWithoutNumber } {
  const sum: { foods_without_number?: FoodsWithoutNumber } = {};
  for (const { food_item } of entries) countNotKnown(sum, food_item);
  return sum;
}
