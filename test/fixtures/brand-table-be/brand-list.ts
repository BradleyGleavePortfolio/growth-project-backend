/**
 * BRAND-TABLE-BE test helpers: the brand list file's shape (BRAND-LIST-BUILDER-BE writes the real one), the
 * hand-written fixture next to this file, and a generated CI-size set for the size and timing cases.
 *
 * The file is a gzip of JSON lines: line 1 describes the build (not a row), then one food a line.
 */
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gzipSync } from 'zlib';

export interface BrandListRow {
  source_key: string;
  barcode: string | null;
  name: string;
  brand: string | null;
  category: string | null;
  calories: number;
  protein_g: number;
  carbs_g: number;
  fat_g: number;
  saturated_fat_g: number | null;
  fiber_g: number | null;
  sugar_g: number | null;
  sodium_mg: number | null;
  serving_description: string | null;
  serving_size_grams: number | null;
  energy_from: string;
  source_file_date: string;
}

export const FIXTURE_FILE = join(__dirname, 'brand-list.jsonl');

/** The hand-written fixture: its line 1 and its rows. */
export function fixtureLines(): string[] {
  return readFileSync(FIXTURE_FILE, 'utf8')
    .split('\n')
    .filter((l) => l !== '');
}

export function fixtureRows(): BrandListRow[] {
  return fixtureLines()
    .slice(1)
    .map((l) => JSON.parse(l) as BrandListRow);
}

/** A brand list file's text: line 1 the build's description, then one row a line. */
export function brandListText(rows: BrandListRow[], extraLines: string[] = []): string {
  const header = { about: 'BRAND-TABLE-BE generated test file', rows: rows.length };
  return (
    [JSON.stringify(header), ...rows.map((r) => JSON.stringify(r)), ...extraLines].join('\n') + '\n'
  );
}

let dir = '';
/** Writes `text` gzipped to a new file in this run's temp folder and returns its path. */
export function writeGz(name: string, text: string): string {
  if (!dir) dir = mkdtempSync(join(tmpdir(), 'brand-table-be-'));
  const path = join(dir, name);
  writeFileSync(path, gzipSync(Buffer.from(text, 'utf8')));
  return path;
}

/** mulberry32: a small seeded generator, so the CI-size set is the same every run. */
function random(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const FOODS = [
  'yogurt',
  'chicken',
  'cheese',
  'bread',
  'cereal',
  'chips',
  'cookies',
  'crackers',
  'juice',
  'milk',
  'soup',
  'pasta',
  'sauce',
  'beans',
  'rice',
  'granola',
  'bar',
  'salsa',
  'butter',
  'jam',
  'tea',
  'coffee',
  'water',
  'soda',
  'candy',
  'chocolate',
  'nuts',
  'almonds',
  'peanuts',
  'popcorn',
  'pretzels',
  'tortillas',
  'bagels',
  'muffins',
  'waffles',
  'pancakes',
  'sausage',
  'bacon',
  'ham',
  'turkey',
  'beef',
  'pork',
  'salmon',
  'tuna',
  'shrimp',
  'pizza',
  'burrito',
  'noodles',
  'dressing',
  'mayonnaise',
  'ketchup',
  'mustard',
  'hummus',
  'oatmeal',
  'smoothie',
  'lemonade',
  'broth',
  'pickles',
  'olives',
  'raisins',
];
const WORDS = [
  'greek',
  'plain',
  'vanilla',
  'strawberry',
  'chocolate',
  'original',
  'organic',
  'natural',
  'classic',
  'light',
  'reduced',
  'fat',
  'free',
  'whole',
  'grain',
  'wheat',
  'sea',
  'salt',
  'honey',
  'roasted',
  'smoked',
  'spicy',
  'mild',
  'sweet',
  'sour',
  'cream',
  'garlic',
  'herb',
  'lemon',
  'lime',
  'orange',
  'apple',
  'cherry',
  'blueberry',
  'peach',
  'mango',
  'coconut',
  'cinnamon',
  'maple',
  'caramel',
  'mint',
  'pepper',
  'cheddar',
  'mozzarella',
  'parmesan',
  'italian',
  'mexican',
  'style',
  'family',
  'size',
  'mini',
  'snack',
  'bites',
  'cups',
  'sticks',
];
const SYLLABLES = [
  'bright',
  'field',
  'val',
  'ley',
  'north',
  'brook',
  'hill',
  'crest',
  'mea',
  'dow',
  'sun',
  'ny',
  'gold',
  'en',
  'oak',
  'river',
  'stone',
  'green',
  'wood',
  'lake',
  'side',
  'farm',
  'ridge',
  'pine',
  'clear',
  'bay',
  'mar',
  'lo',
  'ver',
  'ton',
  'har',
  'vest',
  'prai',
  'rie',
  'cedar',
  'glen',
  'well',
  'spring',
  'maple',
  'rock',
];
const CATEGORIES = [
  'Yogurt',
  'Cheese',
  'Breads & Buns',
  'Cereal',
  'Chips, Pretzels & Snacks',
  'Cookies & Biscuits',
  'Crackers & Biscotti',
  'Juice',
  'Milk',
  'Canned Soup',
  'Pasta by Shape & Type',
  'Pasta Sauces',
  'Canned & Bottled Beans',
  'Rice',
  'Granola Bars',
  'Salsa & Dips',
  'Butter & Spread',
  'Jam, Jelly & Fruit Spreads',
  'Tea Bags',
  'Coffee',
  'Water',
  'Soda',
  'Candy',
  'Chocolate',
  'Popcorn, Peanuts, Seeds & Related Snacks',
  'Frozen Pizza',
  'Frozen Dinners & Entrees',
  'Salad Dressing & Mayonnaise',
  'Ketchup, Mustard, BBQ & Cheese Sauce',
  'Pickles, Olives, Peppers & Relishes',
  'Sausages, Hotdogs & Brats',
  'Pepperoni, Salami & Cold Cuts',
  'Fish & Seafood',
  'Frozen Breakfast Sandwiches, Biscuits & Meals',
  'Plant Based Milk',
];
const SERVINGS: [string, number][] = [
  ['1 cup', 240],
  ['1 container', 170],
  ['2 tbsp', 32],
  ['1 bar', 40],
  ['1 oz', 28],
  ['1 slice', 34],
  ['3 cookies', 30],
  ['1 can', 355],
  ['1 bottle', 500],
  ['1/2 cup', 120],
  ['1 package', 85],
  ['4 pieces', 56],
];

/** The brand names the generated set uses (a few thousand, so a brand covers dozens of rows). */
export function generatedBrand(i: number): string {
  const a = SYLLABLES[i % SYLLABLES.length];
  const b = SYLLABLES[Math.floor(i / SYLLABLES.length) % SYLLABLES.length];
  const tail =
    i >= SYLLABLES.length * SYLLABLES.length
      ? ` ${['Foods', 'Farms', 'Co', 'Kitchen'][i % 4]}`
      : '';
  const word = a + b;
  return word.charAt(0).toUpperCase() + word.slice(1) + tail;
}

const BRANDS = 3000;
const round1 = (n: number) => Math.round(n * 10) / 10;

/**
 * `n` rows in the brand list's shape with lengths like USDA Branded and Open Food Facts US rows (names of three to
 * seven words, brands of one or two words, a category, a short serving or none), half from each source. Row i's
 * barcode is unique; one row in ten has leading zeros and one in twenty has none.
 */
export function generatedRows(n: number, seed = 20271210): BrandListRow[] {
  const r = random(seed);
  const pick = <T>(list: T[]) => list[Math.floor(r() * list.length)];
  // Earlier foods and words are commoner, as in real lists (about a 1/rank spread).
  const skewed = <T>(list: T[]) => list[Math.floor(list.length * r() * r())];
  const rows: BrandListRow[] = [];
  for (let i = 0; i < n; i += 1) {
    const usda = i % 2 === 0;
    const words = Array.from({ length: 1 + Math.floor(r() * 4) }, () => skewed(WORDS));
    const name = [...words, skewed(FOODS), ...(r() < 0.3 ? [pick(WORDS)] : [])]
      .map((w) => w.charAt(0).toUpperCase() + w.slice(1))
      .join(' ');
    const digits = String(10_000_000_000 + i * 7919).slice(-11);
    const barcode =
      i % 20 === 19 ? null : i % 10 === 3 ? `00${digits}` : `${1 + (i % 8)}${digits}0`;
    const fat = round1(r() * 40);
    const carbs = round1(r() * 70);
    const protein = round1(r() * 30);
    const serving = r() < 0.3 ? null : pick(SERVINGS);
    rows.push({
      source_key: usda ? `usda-branded:${3_000_000 + i}` : `off:${String(4_000_000_000_000 + i)}`,
      barcode,
      name,
      brand: r() < 0.05 ? null : generatedBrand(Math.floor(r() * BRANDS)),
      category: r() < 0.1 ? null : pick(CATEGORIES),
      calories: Math.min(900, Math.round(protein * 4 + carbs * 4 + fat * 9)),
      protein_g: protein,
      carbs_g: carbs,
      fat_g: fat,
      saturated_fat_g: r() < 0.2 ? null : round1(fat * r()),
      fiber_g: r() < 0.3 ? null : round1(carbs * 0.2 * r()),
      sugar_g: r() < 0.2 ? null : round1(carbs * r()),
      sodium_mg: r() < 0.1 ? null : Math.round(r() * 1500),
      serving_description: serving ? serving[0] : null,
      serving_size_grams: serving ? serving[1] : null,
      energy_from: usda ? '1008' : 'energy-kcal_100g',
      source_file_date: usda ? '2026-10-29' : '2026-11-02',
    });
  }
  return rows;
}
