import { readFileSync } from 'fs';
import { join } from 'path';
import { readIngredientLine } from '../src/common/ingredient-line';
import { ListsService } from '../src/lists/lists.service';
import { asPrismaDouble } from '../src/regimes/__tests__/prisma-test-double';
import { RecipeLibraryDb } from './utils/recipe-library-db';

type Want = { name: string; q: number | null; unit: string; size: string | null; key: string };
type Rec = { library_key: string; title: string; ingredients: string[]; tags: string[]; contains: string[]; may_contain: string[] };
const load = (f: string) => JSON.parse(readFileSync(join(__dirname, 'utils', f), 'utf8'));
const LIB: Rec[] = load('ls2-recipes.json');
const LINES: Record<string, Want> = load('ls2-lines.json');
const out: string[] = [];
afterAll(() => process.stdout.write(out.map((l) => `@@ ${l}\n`).join('')));

const AT_HOME = ['water', 'ice cubes', 'cooking spray'];
/** The rows by a second reader (not the code of this change): name, size and unit apart, sums of the lines. */
function wanted(recipes: Rec[]) {
  const rows = new Map<string, { names: Set<string>; q: number; ids: Set<string>; lines: string[] }>();
  for (const r of recipes)
    for (const l of r.ingredients) {
      const w = LINES[l];
      if (AT_HOME.includes(w.name.toLowerCase())) continue;
      const k = [w.key, w.size ?? '-', w.unit || '-'].join('|');
      const row = rows.get(k) ?? { names: new Set(), q: 0, ids: new Set(), lines: [] };
      row.names.add(w.size ? `${w.name}, ${w.size}` : w.name);
      row.q += w.q ?? 1;
      row.ids.add(r.library_key);
      row.lines.push(l);
      rows.set(k, row);
    }
  return rows;
}
type Got = { name: string; quantity: number; unit: string; recipe_ids: string[] };
function hold(got: Got[], recipes: Rec[]) {
  const want = [...wanted(recipes).values()];
  expect(got).toHaveLength(want.length);
  for (const w of want) {
    const name = [...w.names].sort((a, b) => b.length - a.length)[0];
    const unit = LINES[w.lines[0]].unit;
    const hit = got.filter((g) => g.name === name && g.unit === unit);
    expect([name, unit, hit.length]).toEqual([name, unit, 1]);
    expect(hit[0].quantity).toBeCloseTo(w.q, 9);
    expect([...hit[0].recipe_ids].sort()).toEqual([...w.ids].sort());
    expect(Object.keys(hit[0]).sort()).toEqual(['name', 'quantity', 'recipe_ids', 'unit']);
  }
  return want;
}
const plain = (s: string) =>
  s.toLowerCase().replace(/[^a-z0-9.% ]+/g, ' ').split(/\s+/).map((w) => w.replace(/(oes|s)$/, (m) => (m === 'oes' ? 'o' : ''))).sort().join(' ');

it('LS2 all 673 lines, each beside a second reader; the note stays whole', () => {
  let n = 0;
  for (const r of LIB)
    for (const l of r.ingredients) {
      n++;
      const got = readIngredientLine(l);
      const w = LINES[l];
      expect([l, got.name, got.quantity, got.unit, got.size]).toEqual([l, w.name, w.q, w.unit, w.size]);
      // Put together again, letter for letter.
      const parts = [got.amount, got.name, got.grams === null ? null : `(${got.grams} g)`].filter(Boolean).join(' ');
      expect(got.note === null ? parts : `${parts}, ${got.note}`).toBe(l);
    }
  expect(n).toBe(673);
});

it('LS2 all 80 on one list', async () => {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  // The guide takes six saved ones: one recipe that holds all lines.
  const all = db.library('all', { id: 'all', ingredients: LIB.flatMap((r) => r.ingredients) });
  db.save('ana', all);
  const got = (await db.services().prep.getWeeklyPrepGuide(ana, '2026-12-28')).aggregated_ingredients;
  const want = [...wanted(LIB).values()];
  expect(got).toHaveLength(want.length);
  for (const w of want) {
    const name = [...w.names].sort((a, b) => b.length - a.length)[0];
    const hit = got.filter((g) => g.name === name && g.unit === LINES[w.lines[0]].unit);
    expect([name, hit.length]).toEqual([name, 1]);
    expect(hit[0].quantity).toBeCloseTo(w.q, 9);
  }
  got.forEach((g) => out.push(`ROW ${g.name} | ${Math.round(g.quantity * 1000) / 1000} | ${g.unit}`));
  const near = new Map<string, string[]>();
  got.forEach((g) => near.set(`${plain(g.name)}|${g.unit}`, [...(near.get(`${plain(g.name)}|${g.unit}`) ?? []), g.name]));
  [...near.values()].filter((v) => v.length > 1).forEach((v) => out.push(`NEAR(80) ${v.join(' <> ')}`));
});

it('LS2 the 52 weeks', async () => {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  for (const r of LIB) db.library(r.library_key, { id: r.library_key, library_key: r.library_key, title: r.title, ingredients: r.ingredients, tags: r.tags, contains: r.contains, may: r.may_contain });
  const { prep } = db.services();
  let rows = 0;
  let near = 0;
  const twoUnits = new Map<string, number>();
  const twoSizes = new Map<string, number>();
  for (let w = 0; w < 52; w++) {
    const day = new Date(Date.UTC(2026, 11, 28) + w * 7 * 864e5).toISOString().slice(0, 10);
    const g = await prep.getWeeklyPrepGuide(ana, day);
    const recipes = LIB.filter((r) => g.recipes.some((x) => x.id === r.library_key));
    expect(recipes).toHaveLength(3);
    const want = hold(g.aggregated_ingredients, recipes);
    for (const x of want) expect(new Set(x.lines.map((l) => LINES[l].size)).size).toBe(1);
    rows += want.length;
    const list = g.aggregated_ingredients;
    list.forEach((a, i) =>
      list.slice(i + 1).forEach((b) => {
        if (a.unit === b.unit && plain(a.name) === plain(b.name)) {
          near++;
          out.push(`NEAR(week ${day}) ${a.name} <> ${b.name}`);
        }
        const bare = (s: string) => plain(s.replace(/, [\d.]+( oz|-inch)$/, ''));
        if (bare(a.name) === bare(b.name)) {
          const m = a.unit === b.unit ? twoSizes : twoUnits;
          const k = `${a.name} [${a.unit}] <> ${b.name} [${b.unit}]`;
          m.set(k, (m.get(k) ?? 0) + 1);
        }
      }),
    );
  }
  out.push(`WEEKS rows ${rows}, near ${near}`);
  twoSizes.forEach((n, k) => out.push(`WEEKS two sizes, two rows: ${k} x${n}`));
  twoUnits.forEach((n, k) => out.push(`WEEKS two units: ${k} x${n}`));
  expect(near).toBe(0);
});

const MINE = [
  '1 can (15 oz) black beans, drained', '2 (6 oz) salmon fillets', 'Chicken breast, 6 oz',
  '1 can diced tomatoes, 28 ounces', '1 can diced tomatoes, 14.5 ounces', '1 can coconut milk, 13.5 fl oz',
  '1 can diced tomatoes, 1 lb 12 oz', '1 can diced tomatoes, 400g', '1 can diced tomatoes 28 oz', '1 can diced tomatoes (28 oz)',
  '2 pieces salmon, 6 oz each', '1 piece salmon, 4 oz', '2 slices bread, 1 oz each',
  '1 sweet potato, 1-inch cubes', '1 zucchini, 1/2-inch slices', '2 pork chops, 3/4 inch thick',
  '1 flour tortilla, 10 inches', '1 flour tortilla, 8 inches', '3 10-inch flour tortillas',
  '1 scoop whey protein, 30 g', '12 almonds, 14 g', '1 cup/240 ml milk', '2 tbsp (30 ml) olive oil',
  '6 16/20 shrimp, peeled', '1 jar marinara, 24 oz', '2 jars marinara, 24 oz', '1 28-oz can crushed tomatoes',
  '1 400 g can crushed tomatoes', '5-6 oz chicken breast', '1/2 an avocado', '1/2 of an avocado', '1 lb ground turkey (93/7)',
  '1 can of chickpeas, 15-oz', '1 can chickpeas, 15oz', '1 can chickpeas, 15 oz.', '1 can soup, 10 1/2 oz',
  '4 chicken thighs, 5-6 oz each', '1 whole chicken, 4 lb', '1 stick butter, 4 oz, softened', '2 bell peppers, 1 red 1 green',
  '2 tbsp-3 tbsp oil', '1 1/2 to 2 lb beef', '1 can + 1 cup corn', '1 X-large egg', '2 dozen eggs', '1 bag rice, 2 L', '1 bottle stock, 1 liter',
  '1 bag frozen peas, 10 large handfuls', '2 cups of', '1 pinch of', '1 of each', '3 90-calorie wraps', '2 100-calorie packs almonds',
  '1 1000 g bag rice', '1 cup or so milk', '2 x400 g cans tomatoes', '2 potatoes, 1 lb', '1 egg + 2 egg whites', '1 tbsp. of honey', '1 cup OF rice',
];
it('LS2 lines a coach will write', async () => {
  for (const l of MINE) {
    const r = readIngredientLine(l);
    out.push(`MINE ${l} => ${JSON.stringify([r.name, r.amount, r.quantity, r.unit, r.size, r.note, r.grams])}`);
    expect(r.quantity === null || (r.quantity > 0 && Number.isFinite(r.quantity))).toBe(true);
    if (r.size !== null) expect((r.note ?? '').startsWith(r.size)).toBe(true);
  }
  const list = async (...lines: string[]) => {
    const db = new RecipeLibraryDb();
    const ana = db.person('ana', 'student');
    lines.forEach((l, i) => db.save('ana', db.library(`r${i}`, { id: `r${i}`, ingredients: [l] })));
    const rows = (await db.services().prep.getWeeklyPrepGuide(ana, '2026-12-28')).aggregated_ingredients;
    out.push(`LIST ${lines.join(' + ')} => ${rows.map((r) => `${r.name} [${r.quantity} ${r.unit}]`).join('; ')}`);
  };
  await list('1 can diced tomatoes, 28 ounces', '1 can diced tomatoes, 14.5 ounces');
  await list('1 flour tortilla, 10 inches', '1 flour tortilla, 8 inches');
  await list('2 pieces salmon, 6 oz each', '1 piece salmon, 4 oz');
  await list('1 can chickpeas, 15-oz', '1 can chickpeas, 15 oz', '1 can chickpeas, 15oz', '1 can chickpeas, 15 oz.');
  await list('2 sweet potatoes', '1 sweet potato, 1-inch cubes');
  await list('Chicken breast, 6 oz', 'Chicken breast, 8 oz');
  await list('1 \u00BD cups milk', '1 \u00BD cups milk');
  await list('1 jar marinara, 24 oz', '2 jars marinara, 24 oz');
  await list('1 pinch of salt', '1 pinch salt', '1 bunch of Parsley', '1 bunch parsley');
});

it('LS2 slow on purpose', () => {
  const n = 50000;
  const bad = [
    `1${' '.repeat(n)}`, `1${' '.repeat(n)}x`, `1 ${'1'.repeat(n)}`, `1 ${'1'.repeat(n)}${' '.repeat(n)}`, `1 cup${' '.repeat(n)}of`,
    `1 cup${' '.repeat(n)}-`, `1 can a, ${'1'.repeat(n)}`, `1 can a, ${'1 '.repeat(n)}`, `1 can a, 1${' '.repeat(n)}oz`, `1 ${'a'.repeat(n)}`,
    `1 can ${'('.repeat(n)}`, `1 can ${' ('.repeat(n)}1`, `${'1/'.repeat(n)}`, `1 cup ${', '.repeat(n)}`, `${' '.repeat(n)}1 cup a`,
  ];
  let worst = 0;
  for (const b of bad) {
    const t = performance.now();
    readIngredientLine(b);
    const ms = performance.now() - t;
    worst = Math.max(worst, ms);
    if (ms > 20) out.push(`SLOW ${Math.round(ms)} ms: ${b.slice(0, 12)}`);
  }
  out.push(`WORST ${worst.toFixed(2)} ms at 50,000`);
  expect(worst).toBeLessThan(500);
});

it('LS2 the grocery list keeps two sizes apart and joins equal ones', async () => {
  type Item = { id: string; name: string; unit: string | null; quantity: number };
  const items: Item[] = [];
  const lists = new ListsService(
    asPrismaDouble({
      listItem: {
        findMany: async ({ where }: { where: { name: { equals: string } } }) => items.filter((i) => i.name.toLowerCase() === where.name.equals.toLowerCase()),
        create: async ({ data }: { data: Omit<Item, 'id'> }) => { items.push({ ...data, id: String(items.length) }); },
        update: async ({ where, data }: { where: { id: string }; data: { quantity: { increment: number } } }) => { items[Number(where.id)].quantity += data.quantity.increment; },
      },
    }),
  );
  for (const [name, unit, quantity] of [['diced tomatoes, 28 oz', 'can', 1], ['diced tomatoes, 14.5 oz', 'can', 2], ['Diced tomatoes, 28 oz', 'Cans', 1], ['whole wheat tortillas, 8-inch', '', 5], ['x', 'constructor', 1]] as const)
    await lists.addItem('ana', 'grocery', { name, unit, quantity });
  items.forEach((i) => out.push(`GROCERY ${i.name} | ${i.quantity} | ${String(i.unit)}`));
  expect(items.map((i) => [i.name, i.quantity, i.unit])).toEqual([['diced tomatoes, 28 oz', 2, 'can'], ['diced tomatoes, 14.5 oz', 2, 'can'], ['whole wheat tortillas, 8-inch', 5, null], ['x', 1, 'constructor']]);
});
