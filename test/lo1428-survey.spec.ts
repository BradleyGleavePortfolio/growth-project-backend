import { readFileSync } from 'fs';
import { join } from 'path';
import { readIngredientLine } from '../src/common/ingredient-line';
import { canonicalIngredientUnit } from '../src/common/ingredient-unit';
import { ListsService } from '../src/lists/lists.service';
import { asPrismaDouble } from '../src/regimes/__tests__/prisma-test-double';
import { RecipeLibraryDb } from './utils/recipe-library-db';

const say = (tag: string, v: unknown) => process.stdout.write(`LO1428|${tag}|${JSON.stringify(v)}\n`);
const BOOK: Array<{ k: string; t: string[]; i: string[] }> = JSON.parse(
  readFileSync(join(__dirname, 'lo1428-lines.json'), 'utf8'),
);
// What main does today with a line (its parseIngredient), to hold the two side by side.
function onMain(raw: string) {
  const t = raw.trim();
  const m = t.match(
    /^([\d./]+)\s*(g|grams?|kg|kilograms?|ml|millilit(?:er|re)s?|l|lit(?:er|re)s?|cups?|tbsp?|tablespoons?|tsp?|teaspoons?|oz|ounces?|lbs?|pounds?|pieces?|cloves?|cans?|slices?|stalks?)\.?\s+(.+)$/i,
  );
  if (m) {
    const [a, b] = m[1].split('/');
    const q = b ? parseFloat(a) / parseFloat(b) : parseFloat(m[1]) || 1;
    return [m[3].split(',')[0].trim(), q, canonicalIngredientUnit(m[2])];
  }
  return [t.split(',')[0].trim(), 1, ''];
}
// What the phone writes at the right of a row today.
const amountShown = (q: number, u: string) =>
  q > 0 && u ? `${Math.round(q * 10) / 10} ${u}` : q > 1 ? `${Math.round(q * 10) / 10}x` : '';
async function guide(...recipes: string[][]) {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  recipes.forEach((ingredients, i) => db.save('ana', db.library(`r${i + 1}`, { id: `r${i + 1}`, ingredients })));
  return (await db.services().prep.getWeeklyPrepGuide(ana, '2026-12-21')).aggregated_ingredients;
}
const KNOWN = [
  '1 1/2 cups all-purpose flour, sifted', '3/4 cup packed light brown sugar', '2 large eggs, lightly beaten',
  '1 (15 oz) can black beans, drained and rinsed', '1 (28-ounce) can crushed tomatoes', '1 can (15 oz) chickpeas, drained',
  'Kosher salt and freshly ground black pepper, to taste', 'salt and pepper to taste', '1 to 2 tbsp olive oil',
  '2-3 cloves garlic, minced', '1 1/2-2 lb boneless, skinless chicken thighs', '1 \u00BD cups milk', '\u00BD cup sour cream',
  '1\u00BD cups milk', '1 cup (240 g) milk', '1/2 cup (120 ml) heavy cream', '1 lb 80/20 ground beef', '80/20 ground beef, 1 lb',
  '2 80/20 beef patties', '1 cup plus 2 tbsp flour', '1 stick unsalted butter, softened', '2 tbsps honey',
  '1 bunch of cilantro, chopped', '1 pinch of salt', '1/2 medium red onion, thinly sliced', '6 oz. dried pasta',
  '1 head garlic, halved', 'Juice of 1 lemon', '3 to 4 lbs beef chuck roast', '1 (2-inch) piece fresh ginger, peeled',
  '1 cup shredded cheese (cheddar, mozzarella)', '8 oz cream cheese (1 block), softened', '2 lbs. potatoes, peeled',
  '2 scoops vanilla whey protein', '1 cup cooked rice (150 g), about 1/2 cup dry', '1 cup warm water', '1 and 1/2 cups sugar',
  '12 fl oz lager', '1 dozen eggs', '2 x 400 g tins chopped tomatoes', '250g/9oz plain flour', '0.5 oz dark chocolate',
  '.5 cup oats', 'Cooking spray, as needed', '1 cup water, plus more as needed', '1 cup ice', '4 (6 oz) salmon fillets, skin on',
  '2 (170 g) salmon fillets', '1 cup half-and-half', '1 T. butter', '1 cup sugar (200 g), plus 2 tbsp', '2 eggs, beaten (100 g)',
  'Salt, pepper, dill to taste', '2 salmon fillets (150g each)', '1 1/2-inch piece ginger, grated', '1 lb 8 oz chicken breast',
  '1 - 2 cups oats, dry', '2 % milk', '6 L eggs', '1 can of beans', '1 cup, packed, brown sugar', '3 oz (85 g) smoked salmon',
];

describe('LO survey', () => {
  it('known lines: the page, the list, main', async () => {
    for (const l of KNOWN) {
      const p = readIngredientLine(l);
      const g = await guide([l]);
      say('known', { l, page: [p.amount, p.name, p.note, p.grams], q: p.quantity, u: p.unit, list: g.map((r) => `${r.name} .. ${amountShown(r.quantity, r.unit)}`), main: onMain(l) });
    }
  });
  it('twice in two recipes', async () => {
    const pairs = [
      ['1 \u00BD cups milk', '2 \u00BD cups milk'], ['1 1/2-2 lb chicken', '2 1/2-2 lb chicken'], ['1 to 3 lb chicken', '2 to 3 lb chicken'],
      ['1 and 1/2 cups flour', '1 and 1/2 cups flour'], ['1/2 onion', '1 onion'], ['1/2 apple', '1/2 apple'], ['1 bunch of cilantro', '1 bunch cilantro'],
      ['1 cup (240 g) milk', '1 cup milk'], ['eggs', '2 eggs'], ['1 can diced tomatoes (794 g), 28 oz', '1 can diced tomatoes (411 g), 14.5 oz'],
      ['1 tomatoes', '1 tomato'], ['1 cherry tomato', '10 cherry tomatoes'], ['1 lime', '2 limes'], ['1 leaf', '2 leaves'],
    ];
    for (const [a, b] of pairs) say('pair', { a, b, list: (await guide([a], [b])).map((r) => [r.name, r.quantity, r.unit]), main: [onMain(a), onMain(b)] });
  });
  it('all lines of the book', async () => {
    const lines = BOOK.flatMap((r) => r.i);
    expect(lines).toHaveLength(673);
    const units: Record<string, number> = {};
    const bad: unknown[] = [];
    let amounts = 0;
    for (const l of lines) {
      const p = readIngredientLine(l);
      units[p.unit] = (units[p.unit] ?? 0) + 1;
      if (p.amount !== null) amounts++;
      const again = [p.amount, p.name].filter(Boolean).join(' ') + (p.grams === null ? '' : ` (${p.grams} g)`) + (p.note === null ? '' : `, ${p.note}`);
      if (!/^[A-Za-z]/.test(p.name) || again !== l || (/^\d/.test(l) && p.amount === null)) bad.push([l, p, again]);
    }
    say('book', { amounts, units, bad });
    expect(bad).toEqual([]);
  });
  it('the lists of the weeks', async () => {
    const db = new RecipeLibraryDb();
    const ana = db.person('ana', 'student');
    for (const r of BOOK) db.library(r.k, { id: r.k, ingredients: r.i, tags: r.t });
    const day = (w: number) => new Date(Date.UTC(2026, 11, 28) + w * 7 * 864e5).toISOString().slice(0, 10);
    for (let w = 0; w < 52; w++) {
      const g = await db.services().prep.getWeeklyPrepGuide(ana, day(w));
      if (w < 2) say('week', { day: day(w), source: g.source, recipes: g.recipes.map((r) => r.id), list: g.aggregated_ingredients.map((r) => `${r.name} .. ${amountShown(r.quantity, r.unit)}`) });
      const names = g.aggregated_ingredients.map((r) => r.name.toLowerCase());
      expect(names.filter((n) => ['water', 'ice cubes', 'cooking spray'].includes(n))).toEqual([]);
      // each line of the three recipes is in one row, and the sums are right
      const sum: Record<string, number> = {};
      for (const r of g.recipes) for (const l of BOOK.find((b) => b.k === r.id)!.i) { const p = readIngredientLine(l); sum[p.unit] = (sum[p.unit] ?? 0) + (['water', 'ice cubes', 'cooking spray'].includes(p.name) ? 0 : (p.quantity ?? 1)); }
      for (const row of g.aggregated_ingredients) sum[row.unit] -= row.quantity;
      for (const u of Object.keys(sum)) expect(Math.abs(sum[u])).toBeLessThan(1e-9);
    }
    for (const saved of [['beef-and-bean-chili', 'mexican-meatballs', 'berry-vanilla-overnight-oats'], ['three-bean-chili', 'ten-minute-bean-chili'], ['beef-and-bean-chili', 'greens-and-beans-soup', 'cabbage-sausage-stew', 'beef-noodle-stew', 'chickpea-tomato-pasta', 'southwest-chicken-soup']]) {
      const l = await guide(...saved.map((k) => BOOK.find((b) => b.k === k)!.i));
      say('saved', { saved, list: l.map((r) => `${r.name} .. ${amountShown(r.quantity, r.unit)}`) });
    }
  });
  it('the grocery list with the new units', async () => {
    const rows: any[] = [
      { id: 'a', name: 'Spinach', unit: 'bags', quantity: 1 }, { id: 'b', name: 'Spinach', unit: 'can', quantity: 1 },
      { id: 'c', name: 'Chicken', unit: 'package', quantity: 1 }, { id: 'd', name: 'Chicken', unit: null, quantity: 1 }, { id: 'e', name: 'Rice', unit: '6 oz', quantity: 1 },
    ];
    const db = { listItem: {
      findMany: async ({ where }: any) => rows.filter((r) => r.name.toLowerCase() === where.name.equals.toLowerCase()),
      update: async ({ where, data }: any) => { const r = rows.find((x) => x.id === where.id); r.quantity += data.quantity.increment; r.unit = data.unit; return r; },
      create: async ({ data }: any) => { rows.push({ id: `n${rows.length}`, ...data }); return data; },
    } };
    const s = new ListsService(asPrismaDouble(db));
    for (const [name, unit, quantity] of [['spinach', 'Bag', 2], ['chicken', 'Packages', 1], ['chicken', 'packet', 1], ['Rice', '6 oz', 1], ['Nori', 'Sheets.', 3], ['nori', 'sheet', 1], ['Eggs', 'cartons', 1]] as const) await s.addItem('u', 'grocery', { name, unit, quantity });
    say('grocery', rows.map((r) => [r.name, r.quantity, r.unit]));
  });
  it('slow patterns and strange words', () => {
    const t = Date.now();
    for (const l of ['1 '.repeat(250), '1' + ' '.repeat(498) + 'x', '('.repeat(500), '1 cup ' + '(1 g'.repeat(120), '1/'.repeat(250), 'a,'.repeat(250), '1 ' + 'a'.repeat(498)]) for (let i = 0; i < 200; i++) readIngredientLine(l);
    say('time', Date.now() - t);
    say('odd', ['constructor', '__proto__', 'toString', 'sheets', ' Bunches. '].map((u) => typeof canonicalIngredientUnit(u)));
    for (const l of ['1 __proto__ cake', '1 constructor', '3 toString', '1 cup constructor', '1\ncup rice', '1\tcup\trice', '1\u00A0cup rice', '2 \u00E9chalotes', '\u00E9clair, small', '000001 egg', '0.000001 cup salt', '999999/1 cups x']) say('odd', [l, readIngredientLine(l)]);
    say('odd', readIngredientLine('1 cup rice') );
  });
});
