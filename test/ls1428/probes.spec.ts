/** LS round 1 probes for growth-project-backend#1428. Lane only: prints what each line gives, before and after. */
import * as fs from 'fs';
import * as path from 'path';
import { readIngredientLine } from '../../src/common/ingredient-line';
import { readIngredientLine as fixedLine } from '../../src/common/ingredient-line.lsfix';
import { canonicalIngredientUnit, isIngredientUnit } from '../../src/common/ingredient-unit';
import { PrepGuideService as NewGuide } from '../../src/prep-guide/prep-guide.service';
import { parseIngredient, PrepGuideService as OldGuide } from '../../src/prep-guide/ls-base.service';
import { ListsService as NewLists } from '../../src/lists/lists.service';
import { ListsService as OldLists } from '../../src/lists/ls-base.service';
import { asPrismaDouble } from '../../src/regimes/__tests__/prisma-test-double';
import { RecipeLibraryDb } from '../utils/recipe-library-db';

type LibRecipe = { library_key: string; title: string; ingredients: string[]; tags: string[]; contains: string[]; may_contain: string[] };
const LIB: LibRecipe[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'recipes.json'), 'utf8'));
const LINES = LIB.flatMap((r) => r.ingredients);
const out: string[] = [];
const say = (tag: string, ...v: unknown[]) => out.push(`LSOUT|${tag}|${v.map((x) => JSON.stringify(x)).join(' ')}`);
afterAll(() => process.stdout.write(`\n${out.join('\n')}\n`));

const H = '\u00BD';
const TYPED = [
  // fractions of every form, mixed numbers
  '1/2 cup milk', '1 1/2 cups milk', '3/2 cups milk', '10/4 cups milk', '1/3 cup milk', '0/5 cup milk', '5/0 cups milk',
  '1/2/3 cups milk', '1 / 2 cup milk', '1/ 2 cup milk', '1.5/2 cups milk', '1/1.5 cups milk', '1\u00A01/2 cups milk', '1\t1/2 cups milk', '1  1/2  cups  milk',
  `${H} cup flour`, `1${H} cups flour`, `1 ${H} cups flour, sifted`, `2 ${H} cups flour`, `1 \u00BC tsp salt`, '1 1\u20442 cups flour', '1\u20442 cup flour', '1 1/2-inch piece ginger', '2 1/2-inch slices ginger', '1 1/2c flour',
  '1 and 1/2 cups flour', '1 & 1/2 cups flour', '1 to 2 cups milk', '1 - 2 cups milk', '1 \u2013 2 cups milk', '1-2 cups milk', '2 or 3 cloves garlic', '1 x 400g can chopped tomatoes', '2 x 400 g cans chopped tomatoes',
  // zero, minus, huge, decimals
  '0 cups milk', '0.0 cups milk', '-1 cup milk', '- 1 cup milk', '\u22121 cup milk', '+1 cup milk', '999999 cups milk', '1000000 cups milk', '1 1234567/2 cups milk', '1 1/1234567 cups milk', '999999 999999/1 cups milk', '1.2345678 cups milk', '1e5 cups milk', '0x10 g milk',
  '1,5 cups milk', '1.5 cups milk', '.5 cup milk', '1. cup milk', '1.5.2 cups milk', '1,000 g flour', '1 000 g flour', '\u0661 cup milk',
  // unit words
  '1 canned tuna', '1 cupcake', '2 bagels', '1 baguette', '1 blockbuster', '2 linked', '1 packaged salad', '1 can\u00F1a', "1 can't", '2 g-free rolls', '1 constructor cake', '1 __proto__ x', '1 hasOwnProperty x', '1 toString x',
  '1 CUP RICE', '1 Tbsp olive oil', '3 T olive oil', '1 t olive oil', '1 c rice', '2 ts salt', '1 tbsp.olive oil', '1 cup/240 ml milk', '1 cup / 240 ml milk', '1 cup + 2 tbsp flour', '1 cup of rice', '1 bunch of parsley', '1 bag of spinach', '1 pinch of salt', '2 tablespoons of olive oil',
  '4 cloves', '1/2 tsp cloves', '2 cans', '1 can', '1 pound cake', '2 sheets', '1 package, frozen',
  // brackets
  '1 cup onion ()', '1 cup onion (g)', '1 cup onion ( 240 g )', '1 cup onion (240g)', '1 cup onion (240 grams)', '1 cup onion (240 g', '1 cup onion(240 g)', '1 cup onion (0 g)', '1 cup onion (-5 g)', '1 lb onion (1,000 g), diced', '1 cup nuts (30 g) and seeds (20 g)', '1 cup nuts (almonds, walnuts)', '1 can beans (drained, rinsed)', '1 cup rice (dry) (180 g), rinsed', '1 cup (240 g) onion, diced', '2 (400 g) cans tomatoes, chopped', '2 (14 oz) cans tomatoes', '1 package (8 oz) cream cheese', '1 can (400 g) beans',
  // empty and odd
  '', ' ', '\n', ',', ', diced', '(240 g)', '1', '1,', '1 ,', 'x', 'salt', 'pepper, to taste', 'About 2 cups flour, sifted', '- 2 eggs', '\u2022 2 eggs', '1 cup rice\n2 eggs', '100% whole wheat bread', '2% milk, cold', '1 cup 2% milk', '00 flour', '7 up', '2 14 oz cans tomatoes', '1 28-ounce can tomatoes', 'Juice of 1 lemon',
];

describe('typed lines', () => {
  it('prints each, before and after', () => {
    for (const l of TYPED) {
      const n = readIngredientLine(l);
      const o = parseIngredient(l);
      const f = fixedLine(l);
      say('TYPED', l, 'NEW', [n.name, n.amount, n.note, n.grams, n.quantity, n.unit], 'OLD', [o.name, o.quantity, o.unit], ...(JSON.stringify(f) === JSON.stringify(n) ? [] : ['FIX', f.name, f.amount]));
      expect(Object.keys(n).sort()).toEqual(['amount', 'grams', 'name', 'note', 'quantity', 'unit']);
      if (n.quantity !== null) expect(n.quantity > 0 && Number.isFinite(n.quantity)).toBe(true);
      expect(n.grams === null || Number.isFinite(n.grams)).toBe(true);
      expect(n.amount === null).toBe(n.quantity === null);
    }
  });
});

describe('slow on purpose', () => {
  const N = [500, 2000, 50000];
  const long: Array<[string, (n: number) => string]> = [
    ['letters', (n) => 'a'.repeat(n)], ['one and letters', (n) => `1 ${'a'.repeat(n)}`], ['one and spaces', (n) => `1${' '.repeat(n)}x`],
    ['spaces then slash', (n) => `1${' '.repeat(n)}1/`], ['open brackets', (n) => `1 cup ${'('.repeat(n)}`], ['bracket digits', (n) => `1 cup ${' (123456'.repeat(n / 8)}`],
    ['nearly grams', (n) => `1 cup a${' (1.123456 g'.repeat(n / 12)}`], ['commas', (n) => `1 cup a${','.repeat(n)}`], ['digits', (n) => '1'.repeat(n)], ['many s', (n) => `1 ${'s'.repeat(n)}`], ['es es', (n) => `1 ${'es'.repeat(n / 2)}`],
    ['spaces after grams', (n) => `1 cup a (1 g)${' '.repeat(n)}b`], ['tabs in front', (n) => `${'\t'.repeat(n)}1 cup a`], ['commas and spaces', (n) => `1 cup a (1 g)${' ,'.repeat(n / 2)}`],
  ];
  it('stays quick', () => {
    for (const [what, make] of long) {
      const ms = N.map((n) => {
        const l = make(n);
        const t = process.hrtime.bigint();
        for (let i = 0; i < 20; i++) readIngredientLine(l);
        return Number(process.hrtime.bigint() - t) / 2e7;
      });
      say('TIME', what, ms.map((m) => Number(m.toFixed(4))));
      expect(ms[1]).toBeLessThan(5);
    }
  });
});

describe('all lines of the recipes to come', () => {
  it('reads each', () => {
    const units: Record<string, number> = {};
    const odd: unknown[] = [];
    let none = 0;
    for (const l of LINES) {
      const r = readIngredientLine(l);
      units[r.unit] = (units[r.unit] ?? 0) + 1;
      if (r.amount === null) none++;
      if (!/^\p{L}/u.test(r.name) || /\d|[(),]/.test(r.name)) odd.push([l, r.name]);
      if (r.amount === null && !/^cooking spray/.test(l)) odd.push(['no amount', l]);
      if (/^\d/.test(l) !== (r.quantity !== null)) odd.push(['amount', l]);
      const g = /\((\d+) g\)/.exec(l);
      if ((g ? Number(g[1]) : null) !== r.grams) odd.push(['grams', l, r.grams]);
      const flat = (s: string) => s.replace(/[\s,]/g, '');
      const back = [r.amount ?? '', r.name, r.grams === null ? '' : `(${r.grams} g)`, r.note ?? ''].join('');
      if (flat(back) !== flat(l)) odd.push(['parts', l, back]);
      if (JSON.stringify(fixedLine(l)) !== JSON.stringify(r)) odd.push(['fix changes it', l]);
      if (r.note && /^\S+ (?:of|or|and)\b/.test(r.note)) say('NOTE', l, r.note);
    }
    say('LIB', { recipes: LIB.length, lines: LINES.length, none, units, odd });
    say('LIBNAMES', [...new Set(LINES.map((l) => readIngredientLine(l)).filter((r) => r.unit === '').map((r) => r.name))].sort());
    expect(LINES).toHaveLength(673);
  });
});

async function buy(kind: 'new' | 'old', recipes: string[][]) {
  const db = new RecipeLibraryDb();
  const ana = db.person('ana', 'student');
  const rows = recipes.map((ingredients, i) => db.library(`r${i + 1}`, { id: `r${i + 1}`, ingredients }));
  for (const row of [...rows].reverse()) db.save('ana', row);
  const prisma = (db.services().prep as unknown as { prisma: never }).prisma;
  const guide = kind === 'new' ? new NewGuide(prisma) : new OldGuide(prisma);
  return (await guide.getWeeklyPrepGuide(ana, '2026-12-21')).aggregated_ingredients.map((r) => [r.name, r.quantity, r.unit, r.recipe_ids.join('+')]);
}

describe('sums', () => {
  const SUMS: Record<string, string[][]> = {
    'oat and oats': [['1 oat'], ['2 oats']], 'pea and peas': [['1 pea'], ['1 cup peas'], ['peas']], glass: [['1 glass'], ['2 glasses'], ['1 Glass']],
    'pepper to taste and peppers': [['pepper, to taste'], ['2 peppers, sliced']], 'pepper twice': [['pepper'], ['1 pepper, sliced']],
    'mint and mints': [['mint, to serve'], ['3 mints']], 'mustard greens': [['1 green'], ['greens']],
    'T and t': [['3 T olive oil'], ['1 t olive oil']], 'tomatoe between': [['1 tomato'], ['1 tomatoe'], ['2 tomatoes'], ['1 tomato']],
    'thirds': [['1/3 cup milk'], ['1/3 cup milk'], ['1/3 cup milk']], 'two thirds': [['2/3 cup milk'], ['2/3 cup milk']], 'tenths': [['0.1 cup milk'], ['0.2 cup milk']],
    'eighths': [['1/8 tsp salt'], ['1/8 tsp salt'], ['1/4 tsp salt']], 'one name two units': [['1 cup onion'], ['1 onion'], ['2 onions'], ['200 g onion'], ['8 oz onion']],
    'sign fraction': [[`1 ${H} cups flour`]], 'sign fraction two': [[`2 ${H} cups flour`], [`1 ${H} cups flour`]], range: [['1 to 2 cups milk', '2 or 3 eggs']],
    'cans of two sizes': [['1 can diced tomatoes (794 g), 28 oz'], ['1 can diced tomatoes (411 g), 14.5 oz, no salt added']],
    'one big can': [['1 can diced tomatoes (794 g), 28 oz']],
    'tortillas of three sizes': [['3 whole wheat tortillas (210 g), 10-inch'], ['10 whole wheat tortillas (300 g), 6-inch, warmed'], ['1 whole wheat tortilla (45 g), 8-inch']],
    fillets: [['1 salmon fillet (142 g), 5 oz'], ['4 salmon fillets (454 g), 4 oz each']],
    'of': [['1 cup of rice'], ['1 cup rice'], ['1 bunch of parsley'], ['1 bunch parsley']],
    water: [['1 ice cube', '12 ice cubes', '1 cup cold water', 'WATER, cold', `1 ${H} cups water`, '1-2 cups water', 'cooking sprays', 'nonstick cooking spray']],
    'grams in front': [['1 cup (240 g) onion, diced'], ['2 cups (480 g) onion, diced'], ['1 cup onion (240 g), diced']],
    empty: [['', ' '], ['']], proto: [['1 constructor'], ['1 __proto__'], ['2 toString']],
    'same recipe twice the line': [['1 egg', '1 egg']],
  };
  it.each(Object.entries(SUMS))('%s', async (what, recipes) => {
    say('SUM', what, 'NEW', await buy('new', recipes), 'OLD', await buy('old', recipes));
  });

  it('the guide of a client who saved nothing, each week of a year, with the 80 recipes', async () => {
    const db = new RecipeLibraryDb();
    const jordan = db.person('jordan', 'student');
    for (const r of LIB) db.library(r.library_key.replace('tgp/', ''), { ingredients: r.ingredients, tags: r.tags, contains: r.contains, may: r.may_contain });
    const prisma = (db.services().prep as unknown as { prisma: never }).prisma;
    let big = 0; let mixed = 0; const seen: unknown[] = [];
    for (let w = 0; w < 52; w++) {
      const week = new Date(Date.UTC(2027, 0, 4) + w * 7 * 864e5).toISOString().slice(0, 10);
      const g = await new NewGuide(prisma).getWeeklyPrepGuide(jordan, week);
      const o = await new OldGuide(prisma).getWeeklyPrepGuide(jordan, week);
      expect(g.recipes.map((r) => r.id)).toEqual(o.recipes.map((r) => r.id));
      const sizes = new Map<string, Set<number>>();
      let isBig = false; let isMixed = false;
      for (const r of g.recipes) for (const l of db.recipes.find((x) => x.id === r.id)!.ingredients as string[]) {
        const p = readIngredientLine(l);
        if (!['can', 'bag', 'package', 'container', 'pouch', 'block', 'packet'].includes(p.unit) || !p.grams) continue;
        const k = `${p.name}|${p.unit}`;
        const set = sizes.get(k) ?? new Set<number>();
        set.add(p.grams / p.quantity!); sizes.set(k, set);
        if (/28 oz/.test(l)) isBig = true;
      }
      for (const [k, s] of sizes) if (s.size > 1) { isMixed = true; seen.push([week, k, [...s], g.aggregated_ingredients.filter((a) => k.startsWith(a.name)), o.aggregated_ingredients.filter((a) => a.name.startsWith(k.split('|')[0]))]); }
      if (isBig) big++; if (isMixed) mixed++;
      for (const a of g.aggregated_ingredients) if (!/^\p{L}/u.test(a.name) || !(a.quantity > 0)) say('WEEKODD', week, a);
    }
    say('WEEKS', { mealPrep: LIB.filter((r) => r.tags.includes('meal-prep')).length, big, mixed, seen });
  });

  it('two of the 80 saved: how many pairs lose a size', async () => {
    const all: unknown[] = []; let pairs = 0;
    const packs = LIB.map((r) => ({ k: r.library_key, p: r.ingredients.map((l) => readIngredientLine(l)) }));
    for (let i = 0; i < packs.length; i++) for (let j = i + 1; j < packs.length; j++) {
      const hit = packs[i].p.some((a) => packs[j].p.some((b) => a.unit === b.unit && a.unit === 'can' && a.name === b.name && a.grams && b.grams && Math.abs(a.grams / a.quantity! - b.grams / b.quantity!) > 50));
      if (hit) { pairs++; if (all.length < 3) all.push([packs[i].k, packs[j].k]); }
    }
    say('PAIRS', pairs, all);
  });

  it('every name of the 80 that joins another name by an s or es', async () => {
    const rows = await buy('new', [LINES]);
    const plain = LINES.map((l) => readIngredientLine(l)).filter((r) => r.unit === '');
    const names = [...new Set(plain.map((r) => r.name.toLowerCase()))];
    say('JOIN', names.filter((n) => names.includes(`${n}s`) || names.includes(`${n}es`)), 'rows', rows.length);
    say('ROWS0', rows.filter((r) => r[2] === '').map((r) => [r[0], r[1]]));
  });
});

describe('the grocery list with the new units', () => {
  const lists = (S: typeof NewLists | typeof OldLists) => {
    const rows: Array<{ id: string; name: string; unit: string | null; quantity: number }> = [];
    const db = {
      listItem: {
        findMany: async ({ where }: { where: { name: { equals: string } } }) => rows.filter((r) => r.name.toLowerCase() === where.name.equals.toLowerCase()),
        create: async ({ data }: { data: { name: string; unit: string | null; quantity: number } }) => { const r = { id: `i${rows.length}`, ...data }; rows.push(r); return r; },
        update: async ({ where, data }: { where: { id: string }; data: { quantity: { increment: number }; unit: string | null } }) => { const r = rows.find((x) => x.id === where.id)!; r.quantity += data.quantity.increment; r.unit = data.unit; return r; },
      },
      $transaction: async (x: Promise<unknown>[]) => Promise.all(x),
    };
    return { rows, s: new (S as typeof NewLists)(asPrismaDouble(db)) };
  };
  it('merges by hand and from the guide', async () => {
    const words = ['bag', 'Bags', 'pouch', 'POUCHES', 'packet', 'packets.', 'pinch', 'pinches', 'block', 'blocks', 'bunch', 'bunches', 'container', 'containers', 'package', 'packages', 'sheet', 'sheets', 'link', 'links', 'pack', 'packs', 'pkg', 'box', 'boxes', 'bottle', 'bottles', 'jar', 'tin', 'tins'];
    for (const [k, S] of [['NEW', NewLists], ['OLD', OldLists]] as const) {
      const { rows, s } = lists(S as typeof NewLists);
      for (const unit of words) await s.addItem('ana', 'grocery', { name: 'thing', unit, quantity: 1 });
      say('LIST', k, rows.map((r) => [r.unit, r.quantity]));
      const b = lists(S as typeof NewLists);
      await b.s.bulkAddItems('ana', 'grocery', [{ name: 'spinach', quantity: 1, unit: 'bag' }, { name: 'eggs', quantity: 3 }, { name: 'rice', quantity: 1.5, unit: 'cup' }]);
      await b.s.addItem('ana', 'grocery', { name: 'Spinach', unit: 'bags', quantity: 2 });
      await b.s.addItem('ana', 'grocery', { name: 'spinach', quantity: 2 });
      await b.s.addItem('ana', 'grocery', { name: 'egg', quantity: 1 });
      await b.s.addItem('ana', 'grocery', { name: 'Eggs', quantity: 1 });
      say('LISTBULK', k, b.rows.map((r) => [r.name, r.quantity, r.unit]));
      for (const unit of ['constructor', '__proto__', 'toString', '...', ' ']) {
        const c = lists(S as typeof NewLists);
        await c.s.addItem('ana', 'grocery', { name: 'thing', unit });
        say('LISTODD', k, unit, typeof c.rows[0].unit, String(c.rows[0].unit).slice(0, 40));
      }
    }
    say('UNITS', ['constructor', '__proto__', 'toString'].map((u) => [u, isIngredientUnit(u), typeof canonicalIngredientUnit(u)]));
  });
});

describe('the page of a recipe', () => {
  it('one entry for each line, twice the same line too, and no hidden recipe leaks', async () => {
    const db = new RecipeLibraryDb();
    const ana = db.person('ana', 'student');
    const r = db.library('x', { ingredients: ['1 egg', '1 egg', '', '2 cups water (480 g)', 'cooking spray'] });
    const page = (await db.services().recipes.getById(r.id, ana)) as { ingredients: string[]; ingredient_lines: Array<{ name: string }> };
    expect(page.ingredient_lines).toHaveLength(page.ingredients.length);
    say('PAGE', page.ingredient_lines.map((l) => l.name));
    const nut = db.library('nut', { may: ['tree_nuts'], ingredients: ['1 cup walnuts'] });
    db.answers('ana', ['nuts']);
    await expect(db.services().recipes.getById(nut.id, ana)).rejects.toMatchObject({ response: { code: 'RECIPE_HIDDEN_FOR_ALLERGENS' } });
  });
});
