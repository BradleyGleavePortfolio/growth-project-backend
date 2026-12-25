// Shared by recipe aggregation and manual-list additions; no weight/volume conversion.
const UNIT_ALIASES: Record<string, string> = {
  cup: 'cup',
  cups: 'cup',
  tbsp: 'tbsp',
  tbs: 'tbsp',
  tablespoon: 'tbsp',
  tablespoons: 'tbsp',
  tsp: 'tsp',
  teaspoon: 'tsp',
  teaspoons: 'tsp',
  lb: 'lb',
  lbs: 'lb',
  pound: 'lb',
  pounds: 'lb',
  oz: 'oz',
  ounce: 'oz',
  ounces: 'oz',
  g: 'g',
  gram: 'g',
  grams: 'g',
  kg: 'kg',
  kilogram: 'kg',
  kilograms: 'kg',
  ml: 'ml',
  milliliter: 'ml',
  milliliters: 'ml',
  millilitre: 'ml',
  millilitres: 'ml',
  l: 'l',
  liter: 'l',
  liters: 'l',
  litre: 'l',
  litres: 'l',
  piece: 'piece',
  pieces: 'piece',
  clove: 'clove',
  cloves: 'clove',
  can: 'can',
  cans: 'can',
  slice: 'slice',
  slices: 'slice',
  stalk: 'stalk',
  stalks: 'stalk',
  bag: 'bag',
  bags: 'bag',
  pouch: 'pouch',
  pouches: 'pouch',
  packet: 'packet',
  packets: 'packet',
  pinch: 'pinch',
  pinches: 'pinch',
  block: 'block',
  blocks: 'block',
  bunch: 'bunch',
  bunches: 'bunch',
  container: 'container',
  containers: 'container',
  package: 'package',
  packages: 'package',
  sheet: 'sheet',
  sheets: 'sheet',
  link: 'link',
  links: 'link',
};

/** True for a whole word that names a unit: "Cups", not "canned". */
export function isIngredientUnit(word: string): boolean {
  return Object.prototype.hasOwnProperty.call(UNIT_ALIASES, word.toLowerCase());
}

export function canonicalIngredientUnit(raw: string | null | undefined): string {
  const normalized = (raw ?? '').trim().toLowerCase();
  let end = normalized.length;
  while (end > 0 && normalized[end - 1] === '.') end--;
  const unit = normalized.slice(0, end);
  return isIngredientUnit(unit) ? UNIT_ALIASES[unit] : unit;
}
