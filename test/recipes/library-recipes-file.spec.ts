/**
 * RECIPES-LOAD-BE: the recipes of the app in prisma/data/library-recipes.json. People cook from them, and an allergy
 * hides a recipe by what stands here, so everything a person relies on has a rule: the numbers and the allergens are
 * found twice (scripts/recipes/check-foods.ts, check-words.ts), every raw food has its safe temperature, every tag is
 * true. A recipe that breaks a rule is named by its key.
 */
import { createHash } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { faultsOfLibrary } from '../../scripts/recipes/check';
import { fromFoods, readTable } from '../../scripts/recipes/check-foods';
import { fromWords, usdaByName } from '../../scripts/recipes/check-words';
import { DATA, MEALS, readLibrary, type LibraryRecipe } from '../../scripts/recipes/file';
import { readIngredientLine } from '../../src/common/ingredient-line';

const recipes = readLibrary();
const table = readTable();
const slug = (r: LibraryRecipe) => r.library_key.replace('tgp/', '');
/** The keys of the recipes that break a rule. */
const naming = (broken: (r: LibraryRecipe) => boolean) => recipes.filter(broken).map(slug);
const lineOf = (r: LibraryRecipe, word: RegExp) => r.ingredients.some((l) => word.test(l));
const tagged = (tag: string) => naming((r) => r.tags.includes(tag));

/** A copy of the file with one recipe changed, so that a mistake can be tried. */
const withChange = (key: string, change: (r: LibraryRecipe) => Partial<LibraryRecipe>) =>
  recipes.map((r) => (slug(r) === key ? { ...r, ...change(r) } : r));

describe('the two checks', () => {
  it('agree with the file and with each other on every recipe', () => {
    expect(faultsOfLibrary(recipes)).toEqual([]);
  });

  it('there are 508: 69 of the 80 of the phone, with their titles and all lines but one, 11 more, the 207 people type, and 221 of the coach', () => {
    const phone = JSON.parse(readFileSync(join(__dirname, 'phone-copy.json'), 'utf8')) as {
      recipes: Record<string, [number, number, string]>;
    };
    const sum = (r: LibraryRecipe) =>
      createHash('sha256')
        .update([r.title, ...r.ingredients].join('\n'))
        .digest('hex');
    const old = recipes.filter((r) => phone.recipes[r.library_key]);
    expect([recipes.length, old.length, Object.keys(phone.recipes).length]).toEqual([508, 69, 80]);
    // Its cup of egg noodles is printed with the 38 g of USDA now, no longer with 57.
    const reworded = old.filter((r) => !sum(r).startsWith(phone.recipes[r.library_key][2]));
    expect(reworded.map(slug)).toEqual(['beef-noodle-stew']);

    // More than 5 percent from the phone's copy: its pork counted the sauce that is thrown away.
    const off = (now: number, then: number) => Math.abs(now - then) > then * 0.05;
    const apart = old.filter((r) => {
      const [calories, protein] = phone.recipes[r.library_key];
      return off(r.calories, calories) || off(r.protein, protein);
    });
    expect(apart.map((r) => [slug(r), r.calories, r.protein]).sort()).toEqual([
      ['roast-pork-chimichurri', 220, 24.1],
    ]);
  });

  // RECIPES-MORE-BE: what a person types, and the dish that must stand there under that name.
  it.each([
    ['pizza', ['skillet-pepperoni-pizza', 'cheese-pizza']],
    ['burger', ['classic-cheeseburger']],
    ['chicken breast', ['baked-chicken-breast']],
    ['omelette', ['ham-and-cheese-omelette']],
    ['spaghetti', ['spaghetti-with-meat-sauce']],
    ['mac and cheese', ['baked-mac-and-cheese']],
    ['lasagna', ['beef-lasagna']],
    ['steak', ['pan-seared-steak']],
    ['chicken alfredo', ['chicken-alfredo']],
    ['chicken parmesan', ['chicken-parmesan']],
    ['burrito bowl', ['chicken-burrito-bowl']],
    ['caesar salad', ['chicken-caesar-salad']],
    ['grilled cheese', ['grilled-cheese-sandwich']],
    ['banana bread', ['banana-bread']],
    ['brownies', ['fudgy-cocoa-brownies']],
    ['breakfast burrito', ['egg-and-cheese-breakfast-burrito']],
    ['chicken noodle soup', ['chicken-noodle-soup']],
    ['egg salad', ['egg-salad-sandwich']],
    ['chicken wings', ['baked-buffalo-chicken-wings']],
    ['chicken nuggets', ['baked-chicken-nuggets']],
    ['pulled pork', ['slow-cooker-pulled-pork']],
    ['cookies', ['peanut-butter-cookies', 'chocolate-chip-cookies']],
    ['fried rice', ['chicken-fried-rice']],
    ["shepherd's pie", ['shepherds-pie']],
    ['shrimp fajitas', ['shrimp-fajitas']],
    ['tuna salad', ['tuna-salad-sandwich']],
    ['salmon foil', ['salmon-foil-packets']],
    ['chicken kabobs', ['chicken-kabobs']],
    ['tortilla soup', ['chicken-tortilla-soup']],
    ['protein shake', ['chocolate-banana-protein-shake']],
    ['hard-boiled eggs', ['hard-boiled-eggs']],
    ['avocado toast', ['avocado-toast-with-eggs']],
    ['breakfast sandwich', ['egg-and-ham-breakfast-sandwich']],
    ['protein pancakes', ['cottage-cheese-protein-pancakes']],
    ['waffles', ['whole-wheat-waffles']],
    ['blueberry muffins', ['blueberry-muffins']],
    ['hash browns', ['hash-browns']],
    ['roast chicken', ['roast-chicken-with-potatoes-and-carrots']],
    ['chicken thighs', ['baked-chicken-thighs']],
    ['chicken tacos', ['chicken-tacos']],
    ['teriyaki chicken', ['teriyaki-chicken']],
    ['barbecue chicken', ['barbecue-chicken-potato', 'oven-barbecue-chicken']],
    ['chicken tikka masala', ['chicken-tikka-masala']],
    ['buffalo chicken dip', ['buffalo-chicken-dip']],
    ['turkey burgers', ['turkey-burgers']],
    ['spaghetti and meatballs', ['spaghetti-and-meatballs']],
    ['stroganoff', ['beef-stroganoff']],
    ['beef tacos', ['beef-tacos']],
    ['pot roast', ['slow-cooker-pot-roast']],
    ['steak fajitas', ['steak-fajitas']],
    ['egg roll', ['egg-roll-in-a-bowl']],
    ['shrimp stir-fry', ['shrimp-stir-fry']],
    ['shrimp tacos', ['shrimp-tacos']],
    ['baked ziti', ['baked-ziti']],
    ['minestrone', ['minestrone']],
    ['cobb salad', ['chicken-cobb-salad']],
    ['sweet potato fries', ['sweet-potato-fries']],
    ['tofu stir-fry', ['tofu-stir-fry']],
  ])('"%s" is in a title, as a person types it', (typed, keys) => {
    const found = naming((r) => r.title.toLowerCase().includes(typed));
    expect(found.slice(0, keys.length)).toEqual(keys);
  });

  it.each<[string, string, (r: LibraryRecipe) => Partial<LibraryRecipe>, string[]]>([
    [
      'an allergen is missing',
      'salmon-wrap',
      (r) => ({ contains: r.contains.filter((c) => c !== 'eggs') }),
      ['check 1, contains', 'check 2, contains'],
    ],
    [
      'a "may contain" is missing',
      'berry-vanilla-overnight-oats',
      () => ({ may_contain: [] }),
      ['check 1, may_contain', 'check 2, may_contain'],
    ],
    [
      'the calories are 8 off',
      'three-bean-chili',
      (r) => ({ calories: r.calories + 8 }),
      ['check 1, calories', 'check 2, calories'],
    ],
    [
      'the protein is half a gram off',
      'simple-guacamole',
      (r) => ({ protein: r.protein + 0.7 }),
      ['check 1, protein', 'check 2, protein'],
    ],
    [
      'the grams of a line change and the numbers do not',
      'turkey-kofta-kebabs',
      (r) => ({ ingredients: r.ingredients.map((l) => l.replace('454 g', '554 g')) }),
      ['check 2, calories', 'check 2, protein', 'check 2, fat'],
    ],
    [
      'a line is another food',
      'simple-guacamole',
      (r) => ({ ingredients: r.ingredients.map((l) => l.replace('garlic', 'hazelnuts')) }),
      ['check 1, line 3', 'check 2, no food for "hazelnuts, minced"'],
    ],
  ])('name a recipe when %s', (_what, key, change, expected) => {
    const faults = faultsOfLibrary(withChange(key, change));
    expect(faults.map((f) => f.slice(0, `tgp/${key}: `.length))).toEqual(
      faults.map(() => `tgp/${key}: `),
    );
    for (const words of expected) expect(faults).toContainEqual(expect.stringContaining(words));
  });

  it('a recipe that only one of the two knows is named', () => {
    const [first, ...rest] = recipes;
    expect(faultsOfLibrary(rest)).toEqual([
      `${first.library_key}: in the working table and not in the file`,
    ]);
    const less = { ...table, recipes: { ...table.recipes, [first.library_key]: [] } };
    expect(faultsOfLibrary(recipes, less)).toEqual([
      `${first.library_key}: check 1, another number of lines in the working table`,
    ]);
  });

  it('the figures of the working table are those of the food search, by the same id', () => {
    type Food = { fdc_id: number } & Record<'calories' | 'protein_g' | 'carbs_g' | 'fat_g', number>;
    const file = gunzipSync(readFileSync(join(DATA, 'usda-foods.jsonl.gz'))).toString('utf8');
    const [head, ...lines] = file.trimEnd().split('\n');
    const foods = [
      ...(JSON.parse(head) as { left_out_built_in: Food[] }).left_out_built_in,
      ...lines.map((line) => JSON.parse(line) as Food),
    ];
    const usda = new Map(foods.map((f) => [String(f.fdc_id), f]));
    // Two foods that USDA lists only by brand; everything else is in the repository already.
    const ids = Object.keys(table.usda);
    expect(ids.filter((id) => !usda.has(id))).toEqual(['2594607', '2629210']);
    const apart = ids.filter((id) => {
      const f = usda.get(id);
      const figures = f ? [f.calories, f.protein_g, f.carbs_g, f.fat_g] : [];
      return figures.some((figure, n) => Math.abs(figure - table.usda[id].per_100g[n]) > 0.051);
    });
    expect(apart).toEqual([]);
  });

  it('fewer grams are eaten than printed only where the reason stands: wedges, pods, a sauce thrown away', () => {
    const less = recipes.flatMap((r) =>
      table.recipes[r.library_key].flatMap((line, i) => {
        const { grams } = readIngredientLine(r.ingredients[i]);
        const eaten = line.usda.reduce((n, [, g]) => n + g, 0);
        // Without a reason the grams are the printed ones, rounded to a whole gram.
        const fits = grams === null ? eaten < 1 : Math.abs(grams - eaten) <= 0.51;
        return fits === (line.why === undefined) ? [] : [`${slug(r)}: ${r.ingredients[i]}`];
      }),
    );
    expect(less).toEqual([]);
    const why = Object.entries(table.recipes).flatMap(([key, lines]) =>
      lines.flatMap((line) => (line.why ? [`${line.why}: ${key.replace('tgp/', '')}`] : [])),
    );
    expect([...new Set(why)].sort()).toEqual([
      '38 percent of a wing is bone: baked-buffalo-chicken-wings',
      'a fifth of a thigh is bone: ginger-orange-chicken-thighs-with-bok-choy',
      'a fifth of the breast is bone: creamy-chicken-and-gnocchi-soup',
      'a quarter is left in the bag: roast-pork-chimichurri',
      'a quarter of the marinade stays on the cheese: marinated-feta-and-red-peppers',
      'a quarter of the marinade stays on the cheese: marinated-mozzarella-and-tomatoes',
      'a third of a drumstick is bone: air-fryer-chicken-drumsticks',
      'about a third of a whole chicken is bone: roast-chicken-with-potatoes-and-carrots',
      'half is left in the bag: baked-balsamic-tofu',
      'only the juice is eaten: sheet-pan-chicken-thighs-with-cauliflower-and-brussels-sprouts',
      'the beans without the pods: garlic-edamame',
      'the juice of the lemons: lemon-pepper-fish-and-vegetables',
      expect.stringContaining('the juice of the wedges: '),
      expect.stringContaining('the juice of the wedges: '),
      'the pits are a tenth of the cherries: cherry-pie-overnight-oats',
      'the rind is taken out: ground-turkey-and-barley-soup',
      'the sprigs are taken out: creamy-mushroom-tortellini-bake',
      'the stems are 43 percent: smothered-greens',
      'the syrup that the sauce does not use is thrown away: ginger-orange-chicken-thighs-with-bok-choy',
      'three quarters of the pesto are kept for another meal: chicken-wrap-with-spinach-pesto',
    ]);
  });

  it('a sauce that is thrown away is counted in part in both checks, and never by silence', () => {
    const thrown = (r: LibraryRecipe) => /throw away the sauce/i.test(r.instructions.join(' '));
    expect(naming(thrown).sort()).toEqual([
      'baked-balsamic-tofu',
      'marinated-feta-and-red-peppers',
      'marinated-mozzarella-and-tomatoes',
      'roast-pork-chimichurri',
    ]);
    const usda = usdaByName();
    // The same lines under a key that no list of sauces knows count whole: more than the file says.
    for (const r of recipes.filter(thrown)) {
      const found = fromWords({ ...r, library_key: 'tgp/x', instructions: ['Eat.'] }, usda);
      const whole = typeof found === 'string' ? 0 : found.calories;
      expect([slug(r), whole > r.calories * 1.1]).toEqual([slug(r), true]);
    }
    const more = withChange('simple-guacamole', (r) => ({
      instructions: [...r.instructions, 'Throw away the sauce from the bag.'],
    }));
    expect(faultsOfLibrary(more)).toEqual([
      'tgp/simple-guacamole: check 2, a sauce is thrown away, and how much of it is eaten stands nowhere',
    ]);
  });
});

describe('a word nobody looked up', () => {
  const [plain] = recipes;
  const usda = usdaByName();
  const read = (line: string) => fromWords({ ...plain, servings: 1, ingredients: [line] }, usda);
  const besideRice =
    (code: string) =>
    (food: string): [string, string] => [`1 cup cooked brown rice (195 g), with ${food}`, code];

  // Lines whose author forgot the allergen in the file and in the working table alike: the words alone must tell.
  it.each<[string, string]>([
    ['2 tbsp basil pesto (30 g)', 'tree_nuts'],
    ['1 cup wheat berries (180 g), cooked', 'gluten'],
    ['1 lb pork chops (454 g), marinated in teriyaki', 'soy'],
    ['1 cup cooked brown rice (195 g), with furikake', 'fish'],
    ['1 cup canned pumpkin (245 g), with marzipan', 'tree_nuts'],
    ['1 lb chicken breast (454 g), in satay sauce', 'peanuts'],
    ['1 lb chicken breast (454 g), with panko', 'gluten'],
    ['1 lb white fish (454 g), with aioli', 'eggs'],
    ['1 lb ground beef (454 g), with worcestershire', 'fish'],
    ['1 cup cooked brown rice (195 g), with tamari', 'soy'],
    ['1 cup cooked brown rice (195 g), with hoisin', 'gluten'],
    ['1 cup broccoli (91 g), with ghee', 'dairy'],
    ['1 cup carrots (128 g), with hummus', 'sesame'],
    ['1 cup black beans (172 g), with orzo', 'gluten'],
    ['1 cup spinach (30 g), with ricotta', 'dairy'],
    ['1 cup mushrooms (70 g), with oyster sauce', 'shellfish'],
    ['1 cup cabbage (89 g), with miso', 'soy'],
    // Two words the lists know, and together a food with an allergen.
    ...['chopped nuts', 'mixed nuts', 'nuts and seeds', 'nut butter'].map(besideRice('tree_nuts')),
    ...['stir-fry sauce', 'black bean sauce', 'brown sauce', 'bean paste'].map(besideRice('soy')),
    ...['red curry paste', 'green curry paste'].map(besideRice('fish')),
    ...['whole grain', 'tomato soup', 'dry onion mix'].map(besideRice('gluten')),
    ['1 cup cooked brown rice (195 g), in white sauce', 'dairy'],
    ['1/4 cup nut butter (60 g)', 'tree_nuts'],
    ['1 can onion soup (300 g)', 'gluten'],
    ...['spaghetti', 'macaroni', 'fettuccine', 'lasagna noodles', 'hamburger buns'].map(
      besideRice('gluten'),
    ),
    ...['macaroni', 'spaghetti', 'couscous', 'cocoa powder'].map(besideRice('eggs')),
    ...['bread', 'breadcrumbs', 'hamburger buns', 'English muffin', 'pita'].map(besideRice('eggs')),
    ...['English muffin', 'pita'].map(besideRice('tree_nuts')),
    ...['pepperoni', 'hamburger buns', 'cocoa powder', 'chocolate chips'].map(besideRice('soy')),
    ...['pepperoni', 'evaporated milk', 'cream cheese', 'ricotta'].map(besideRice('dairy')),
    ...['hamburger buns', 'cocoa powder', 'chocolate chips'].map(besideRice('tree_nuts')),
    ...['cocoa powder', 'chocolate chips'].map(besideRice('peanuts')),
    ...['dairy', 'gluten'].map((code) => besideRice(code)('chocolate chips')),
    // OWNER-RECIPES: what is baked without the word bread, and the words that came with its dishes.
    ...['bagel', 'cake', 'cookies', 'pastry', 'baguette', 'gnocchi', 'ravioli', 'potstickers'].map(
      besideRice('gluten'),
    ),
    ...['gruyere', 'halloumi', 'mascarpone', 'half-and-half', 'pecorino'].map(besideRice('dairy')),
    ...['gnocchi', 'ravioli', 'white wine'].map(besideRice('eggs')),
    ...['everything bagel seasoning', "za'atar", 'potstickers'].map(besideRice('sesame')),
    ...['furikake', 'chili crisp', 'cookie butter', 'tuna'].map(besideRice('soy')),
    ...['almond butter', 'pine nuts', 'chili crisp'].map(besideRice('peanuts')),
  ])('%s: its allergen is found, or the line is named', (line, code) => {
    const found = read(line);
    if (typeof found !== 'string')
      expect([...found.contains, ...found.may_contain]).toContain(code);
    else expect(found).toMatch(/^no (list knows|food for) "/);
  });

  // Words no list has, with an allergen or without one: beside a food the checks know, each is named.
  it.each([
    ...['gochujang', 'surimi', 'nougat', 'gianduja', 'tzatziki', 'roux', 'tempura', 'couverture'],
    ...['brioche', 'filo', 'dukkah', 'remoulade', 'kimchi', 'ponzu', 'carob', 'whatever'],
  ])('"with %s" is named', (word) => {
    for (const food of ['cooked brown rice', 'pork chops', 'banana'])
      expect(read(`1 cup ${food} (100 g), with ${word}`)).toBe(
        `no list knows "${word}" in "${food}, with ${word}"`,
      );
  });

  it('a recipe with such a line stays out, although the working table and the numbers agree', () => {
    const more = withChange('simple-guacamole', ({ ingredients: [first, ...rest] }) => ({
      ingredients: [`${first}, with nougat`, ...rest],
    }));
    expect(faultsOfLibrary(more)).toEqual([
      expect.stringMatching(/^tgp\/simple-guacamole: check 2, no list knows "nougat" in "avocado/),
    ]);
  });
});

describe('the shape of the file', () => {
  const [one, two] = recipes;
  const wrong = (change: object, of = one) => faultsOfLibrary([{ ...of, ...change }, two]);
  const key = one.library_key;

  it.each<[string, object, string[]]>([
    ['the key again in capitals', { library_key: two.library_key.toUpperCase() }, ['library_key']],
    ['no key', { library_key: '' }, ['library_key']],
    ['a code twice', { contains: ['dairy', 'dairy'] }, ['contains', 'an allergen in both lists']],
    ['a code nobody knows', { contains: ['milk'] }, ['contains']],
    ['a code in both lists', { may_contain: ['dairy'] }, ['an allergen in both lists']],
    ['two steps', { instructions: ['Stir.', 'Eat.'] }, ['steps']],
    ['eight steps', { instructions: Array.from({ length: 8 }, () => 'Stir.') }, ['steps']],
    ['an empty line', { ingredients: ['1 egg (50 g)', ' '] }, ['ingredients']],
    ['a meal the app does not know', { meal: 'brunch' }, ['meal', 'meal tag']],
    ['no calories', { calories: 0 }, ['calories']],
    ['a number as a word', { protein: '20' }, ['protein']],
    ['no servings', { servings: 0 }, ['servings']],
    ['no source', { source_name: '' }, ['source_name']],
    ['a page of no book', { source_name: null }, ['source_name']],
    ['a book without the page', { source_page: null }, ['source_page']],
    ['a picture', { image_url: 'https://example.com/a.jpg' }, ['its fields']],
  ])('refuses %s', (_what, change, why) => {
    const named = 'library_key' in change ? change.library_key || 'recipe 1' : key;
    const faults = wrong(change).filter((f) => !f.includes('a second'));
    expect(faults).toEqual(why.map((w) => `${named}: ${w}`));
  });

  it('refuses the same key or title twice, in any capitals, and an empty file', () => {
    expect(wrong({ library_key: two.library_key })).toEqual([`${two.library_key}: a second key`]);
    expect(wrong({ title: two.title.toUpperCase() })).toEqual([
      `${two.library_key}: a second title`,
    ]);
    expect(faultsOfLibrary([])).toEqual(['the file holds no recipes']);
  });
});

describe('safe to cook', () => {
  /** The US government's table: poultry 165, ground meat 160, pork, lamb and fish 145, eggs 160 F. */
  const RAW: [string, RegExp, number[], number][] = [
    [
      'poultry',
      /(?<!cooked )chicken (breast|tenders|wings|thighs|drumsticks|potstickers)(?! in water)|ground (chicken|turkey)|whole chicken/,
      [165],
      58,
    ],
    ['ground beef', /ground beef/, [160, 165], 20],
    ['steak', /steak/, [145], 4],
    ['beef in pieces', /beef (stew meat|eye of round)/, [145], 2],
    ['pork', /pork(?! shoulder)/, [145], 6],
    // Past the safe 145, up to where it can be pulled apart.
    ['pork shoulder and chuck roast', /pork shoulder|chuck roast/, [195], 3],
    // 165 for what a microwave cooks, because it heats unevenly.
    ['fish and shrimp', /salmon fillet|white fish|\bcod\b|tilapia|shrimp/, [145, 165], 20],
    // 200 is the middle of a loaf that is done.
    ['eggs', /\beggs?\b(?! noodles)/, [160, 165, 200], 87],
  ];
  /** The steps without the line on leftovers, which has a temperature of its own. */
  const cooking = (r: LibraryRecipe) => r.instructions.filter((s) => !/reheat/i.test(s)).join(' ');

  it.each(RAW)('%s: every recipe with it says the temperature', (_food, word, safe, count) => {
    const raw = recipes.filter((r) => lineOf(r, word));
    expect(raw).toHaveLength(count);
    const without = raw.filter((r) => !safe.some((t) => cooking(r).includes(`${t}\u00b0F`)));
    expect(without.map(slug)).toEqual([]);
  });

  it('a step names one temperature to reach, not two', () => {
    const two = /\d+\u00b0F[^.]*[;,][^.]*\d+\u00b0F/;
    const steps = recipes.flatMap((r) => r.instructions.filter((s) => two.test(s)).map(() => r));
    expect(steps.map(slug)).toEqual([]);
  });

  it('no raw food is missed: any other meat, fish or egg in a line is cooked, canned or cured', () => {
    const animal =
      /chicken|turkey|beef|steak|pork|bacon|lamb|\bham\b|sausage|kielbasa|pepperoni|salmon|tuna|fish|\bcod\b|tilapia|shrimp|\beggs?\b/;
    const done =
      /(?<!un)cooked|in (water|olive oil)|deli|smoked (turkey|salmon)|Canadian bacon|pepperoni|broth|soup|egg noodles|fish sauce/;
    const left = recipes.flatMap((r) =>
      r.ingredients.filter((l) => animal.test(l) && !done.test(l)),
    );
    const bacon = /(?<!cooked |Canadian )bacon/;
    expect(left.filter((l) => !bacon.test(l) && !RAW.some(([, w]) => w.test(l)))).toEqual([]);
    // Raw bacon has no temperature to measure: it is cooked until it is crisp.
    const raw = recipes.filter((r) => lineOf(r, bacon));
    expect(raw.map(slug)).toEqual([
      'creamy-green-bean-casserole-with-bacon',
      'german-potato-salad',
    ]);
    expect(raw.filter((r) => !/crisp/.test(cooking(r))).map(slug)).toEqual([]);
  });

  it('pork, lamb and steak rest for at least 3 minutes', () => {
    const rested = /\brest for (3|5|10) minutes/i;
    expect(naming((r) => lineOf(r, /pork|lamb|steak/) && !rested.test(cooking(r)))).toEqual([]);
  });

  it('hot food in a blender: the step says how the steam gets out', () => {
    const missing = naming((r) => {
      const at = r.instructions.findIndex((s) => /\bblend\b/i.test(s) && !/processor/.test(s));
      const before = r.instructions.slice(0, Math.max(at, 0)).join(' ');
      const hot = /\b(boil|simmer|roast|bake|cook|microwave)\b/i.test(before);
      return hot && !/Hold a towel over the hole of the lid/.test(r.instructions[at]);
    });
    expect(missing).toEqual([]);
  });

  it('frozen corn and edamame are cooked, as their bags say', () => {
    const cold = (food: string) =>
      naming((r) => {
        if (!lineOf(r, new RegExp(`frozen .*${food}`))) return false;
        const at = r.instructions.findIndex((s) => new RegExp(`${food}|vegetables`, 'i').test(s));
        return !/cook|bake|microwave|simmer|boil/i.test(r.instructions.slice(at).join(' '));
      });
    expect([...cold('corn'), ...cold('edamame')]).toEqual([]);
  });

  it('what keeps for days says how many, and hot food how to warm it', () => {
    const keeps = /\bkeeps? (\d+) (days|weeks) in|in the fridge for up to 3 days|closed (jar|box)/;
    expect(
      naming((r) => r.tags.includes('meal-prep') && !keeps.test(r.instructions.join(' '))),
    ).toEqual([]);
  });
});

describe('true to its words', () => {
  const meat = /chicken|turkey|beef|steak|pork|bacon|lamb|\bham\b|sausage|kielbasa|pepperoni/;
  const fish = /salmon|tuna|fish\b|\bcod\b|tilapia|shrimp|worcestershire|anchov|furikake/i;
  // Parmesan and its kind are made with animal rennet as a rule; pesto and the filling of ravioli and tortellini hold it.
  const none = [
    meat,
    fish,
    /parmesan|pesto|gelatin|pecorino|gruyere|asiago|provolone|ravioli|tortellini/i,
  ];

  const alcohol =
    /\b(wine|sherry|champagne)\b(?! vinegar)|\b(beer|ale|stout|hard cider|rum|brandy|cognac|bourbon|whiske?y|vodka|tequila|gin|liqueur|kahlua|amaretto|marsala|madeira|vermouth|sake|mirin)\b/i;

  it.each<[string, (r: LibraryRecipe) => boolean]>([
    ['low-carb', (r) => r.carbs <= 15],
    ['high-protein', (r) => r.protein >= 25],
    ['dairy-free', (r) => ![...r.contains, ...r.may_contain].includes('dairy')],
    ['gluten-free', (r) => ![...r.contains, ...r.may_contain].includes('gluten')],
    // Pepperoni and kielbasa are made of both; a bought pie crust is often made with lard.
    ['has-pork', (r) => lineOf(r, /pork|bacon|\bham\b|sausage|kielbasa|pepperoni|pie crust/)],
    ['has-beef', (r) => lineOf(r, /beef|steak|kielbasa|pepperoni/)],
    // A drink that is cooked in it; vinegar and the drops of an extract are none.
    ['has-alcohol', (r) => lineOf(r, alcohol)],
    ['pescatarian', (r) => !lineOf(r, meat)],
    ['vegetarian', (r) => !none.some((word) => lineOf(r, word))],
    [
      'vegan',
      (r) =>
        !none.some((word) => lineOf(r, word)) &&
        !lineOf(r, /honey/) &&
        // Many chocolates are made with milk, and some Italian dressings with egg or cheese.
        !lineOf(r, /(?<!vegan (dark |semisweet |Italian ))(chocolate|dressing)/) &&
        !r.contains.some((c) => c === 'dairy' || c === 'eggs'),
    ],
  ])('%s stands on exactly the recipes that are', (tag, is) => {
    expect(tagged(tag)).toEqual(naming(is));
    expect(tagged(tag).length).toBeGreaterThan(0);
  });

  it('low-carb: at most 15 g by both checks, and some for every meal', () => {
    const usda = usdaByName();
    const carbs = (r: LibraryRecipe) =>
      [fromFoods(r, table), fromWords(r, usda)].map((f) => (typeof f === 'string' ? 99 : f.carbs));
    const low = recipes.filter((r) => r.tags.includes('low-carb'));
    expect(low.filter((r) => Math.max(...carbs(r)) > 15).map(slug)).toEqual([]);
    const count = MEALS.map((meal) => low.filter((r) => r.meal === meal).length);
    expect(count).toEqual([13, 13, 32, 36]);
  });

  it('the time to prepare has the waiting in it, but for what stands overnight', () => {
    const minutes = (r: LibraryRecipe) =>
      r.instructions
        .flatMap((step) => step.split('. '))
        .filter((s) => /\b(chill|press|cool)\b/i.test(s))
        .reduce((sum, s) => sum + Number(/(\d+) minutes/.exec(s)?.[1] ?? 0), 0);
    const waits = recipes.filter((r) => !r.tags.includes('overnight') && minutes(r) > 0);
    expect(waits.length).toBeGreaterThanOrEqual(5);
    expect(waits.filter((r) => r.prep_time_min <= minutes(r)).map(slug)).toEqual([]);
    // Preparing and cooking together, with the longest time of every step.
    const total = (key: string) =>
      recipes.filter((r) => slug(r) === key).map((r) => r.prep_time_min + r.cook_time_min);
    expect(
      [
        'baked-balsamic-tofu',
        'roast-pork-chimichurri',
        'mediterranean-lentil-salad',
        'slow-cooker-salsa-chicken',
      ].flatMap(total),
    ).toEqual([85, 65, 80, 270]);
  });

  it('the printed minutes hold the longest time that the steps name, one after the other', () => {
    /** A time of another day, or one that runs beside or inside another. */
    const beside =
      /\b(keeps?|leftovers|reheat|every|meanwhile|for the last)\b|^while |minutes left|for up to/i;
    const heat =
      /\b(bake|boil|broil|brown|cook|grill|heat|melts?|microwave|rests?|roast|sit|simmer|stir|warm(?! water))\b/i;
    const longest = (r: LibraryRecipe, word: RegExp) =>
      r.instructions
        .flatMap((step) => step.split('. '))
        .filter((s) => word.test(s) && !beside.test(s))
        .flatMap((s) => {
          const times = s.replace(/, or .*/, '').matchAll(/(\d+)(?: to (\d+))? (min|hour)/g);
          const sides = /on each side/.test(s) ? 2 : 1;
          return [...times].map(
            ([, a, b, unit]) => sides * Number(b ?? a) * (unit === 'hour' ? 60 : 1),
          );
        })
        .reduce((sum, minutes) => sum + minutes, 0);
    const day = recipes.filter((r) => !r.tags.includes('overnight'));
    expect(naming((r) => longest(r, /./) > 0).length).toBeGreaterThan(200);
    const all = (r: LibraryRecipe) => r.prep_time_min + r.cook_time_min;
    expect(day.filter((r) => longest(r, /./) > all(r)).map(slug)).toEqual([]);
    // At the stove, but for what is chilled, pressed or blended while preparing.
    const stove = day.filter((r) => longest(r, heat) > r.cook_time_min);
    expect(stove.map(slug)).toEqual([]);
  });

  it('a step that chills, cools, rests or soaks names its minutes, or stands here with the reason', () => {
    const without: Record<string, string> = {
      'baked-french-toast: Let it cool a little.': 'a few spoons of butter, warm for half a minute',
      'tuna-cabbage-salad: Eat it now, or chill it first.': 'it is ready without',
      'ranch-roasted-chickpeas: They crisp as they cool.': 'no wait, it says what happens',
      'cheddar-herb-almonds: Cool before you eat.': 'only until they do not burn the mouth',
      'cheddar-herb-almonds: They crisp as they cool.': 'no wait, it says what happens',
      'cottage-cheese-herb-dip: Eat it right away, or chill it first.': 'it is ready without',
      'fudgy-cocoa-brownies: Cool them in the pan before you cut 12 pieces.':
        'done and safe when they leave the oven; our own dish, no page names a time',
      'turkey-picadillo-tacos: Cover the raisins with warm water and let them soak while you cook the turkey.':
        'it says how long: as long as the turkey, 6 to 8 minutes in the next step',
      'savory-beef-pie: Let it cool a little.': 'only while the oven heats, the next step',
      'sweet-potato-chocolate-chip-muffins: Let it cool a little.':
        'only while the flour and the spices are mixed, the next step',
      'vegetable-potato-salad: Cool the eggs in cold water, peel them, and cut them into quarters.':
        'cold water from the tap, only until a hand can hold them',
      'cashew-crunch-salad: Cook the edamame as the package says and cool it under cold water.':
        'only under the tap, until it is cold',
      'zucchini-bread: Let it cool before you cut it into 12 slices.':
        'done and safe when it leaves the oven; the page names no time',
      'grilled-chicken-taco-salad: Meanwhile cook the corn as the package says and cool it under cold water.':
        'only under the tap, until it is cold',
      'maple-pecan-granola: Let the granola cool on the sheet.':
        'done when it leaves the oven; the page names no time',
      'turkey-meatloaf-with-cranberry-glaze: Let it cool a little.':
        'only off the heat before the raw turkey goes in; the page names no time',
      'cornbread: Let it cool, then cut it into 10 pieces.':
        'done and safe when it leaves the oven; the book names no time',
      'candied-yams: Let them cool, peel them, and cut them into 1/4-inch slices.':
        'only until a hand can hold them; the book names no time',
      'peach-cobbler: Let it cool a little and cut it into 8 squares.':
        'done and safe when it leaves the oven; the book names no time',
      'sweet-potato-pie: Let it cool before you cut it into 8 slices.':
        'done and safe when it leaves the oven; the book names no time',
      'vegetable-kabobs: Soak wooden skewers in water while it cooks.':
        'it says how long: as long as the corn, 10 minutes in the same step',
      'honey-flan: Stand the cups in a baking dish and set it in the oven.':
        'no wait, it says where they go',
      'tiramisu-yogurt-cheesecake: Stand the cookies in it in a row, 1/3 inch apart.':
        'no wait, it says where they go',
      'roasted-vegetable-lentil-hash-with-lemon-yogurt: Drain and rinse cool.':
        'only under the tap, until they are cold',
      'chopped-taco-salad-with-black-beans: Cook the corn as the bag says and cool it under cold water.':
        'only under the tap, until it is cold',
      'french-lentil-salad: Drain and rinse cool.': 'only under the tap, until they are cold',
    };
    const wait = /\b(chill|cool|(?<!the )rest|marinate|soak|sit|stand)\b/i;
    const steps = recipes.flatMap((r) =>
      r.instructions
        .flatMap((step) => step.split(/(?<=\.) /))
        .filter((s) => wait.test(s) && !/\d+ (minute|hour|day)s?\b/.test(s))
        .map((s) => `${slug(r)}: ${s}`),
    );
    expect(steps).toEqual(Object.keys(without));
  });

  it('promises no week where it keeps for days', () => {
    expect(naming((r) => /\bweek\b/i.test(`${r.title} ${r.description}`))).toEqual([]);
  });

  it('promises nothing for the body, and claims no named diet', () => {
    const words =
      /heal|treat|cure|disease|weight|slim|diabet|keto|paleo|detox|burn|medic|inflamm|immun|guilt|boost/i;
    const read = (r: LibraryRecipe) =>
      [r.title, r.description, ...r.instructions, ...r.tags].join(' ');
    expect(naming((r) => words.test(read(r)))).toEqual([]);
  });

  it('calories fit protein, carbs and fat (4, 4 and 9 a gram) within 12 percent', () => {
    const sum = (r: LibraryRecipe) => 4 * r.protein + 4 * r.carbs + 9 * r.fat;
    expect(naming((r) => Math.abs(sum(r) - r.calories) > r.calories * 0.12)).toEqual([]);
  });

  it('every line can be read by the grocery list, with an amount or as a pinch', () => {
    const read = recipes.flatMap((r) => r.ingredients.map(readIngredientLine));
    expect(read.filter((l) => l.quantity === null).map((l) => l.name)).toEqual(
      read.filter((l) => l.name === 'cooking spray').map(() => 'cooking spray'),
    );
  });

  const sources = readFileSync(join(DATA, 'library-recipes.sources.md'), 'utf8');

  it('foods that are made alike carry the same allergens, whichever name a line gives them', () => {
    const same = (...names: string[]) =>
      new Set(names.map((n) => JSON.stringify(table.foods[n] ?? `no food ${n}`)));
    const baked = ['whole wheat English muffin', 'whole wheat pita', 'whole wheat pitas'];
    expect(same('whole grain bread', 'whole wheat hamburger buns', ...baked)).toEqual(
      new Set([
        JSON.stringify({
          contains: ['gluten'],
          may_contain: ['tree_nuts', 'dairy', 'eggs', 'soy', 'sesame'],
        }),
      ]),
    );
    // Crumbs often hold egg; no label seen names nuts on them.
    expect(table.foods['panko breadcrumbs'].may_contain).toEqual([
      ...['dairy', 'eggs', 'soy', 'sesame'],
    ]);
    // Dry pasta: many labels name egg, and nearly as many soy.
    const wheat = ['pasta', 'whole grain pasta', 'spaghetti', 'macaroni', 'fettuccine'];
    expect(same(...wheat, 'lasagna noodles', 'couscous')).toEqual(
      new Set([JSON.stringify({ contains: ['gluten'], may_contain: ['eggs', 'soy'] })]),
    );
    expect(table.foods['egg noodles'].may_contain).toEqual(['soy']);
    // Lentils grow beside wheat and soy; a mill that grinds flaxseed grinds nuts and soy too.
    expect(same('lentils', 'green or brown lentils', 'red lentils')).toEqual(
      new Set([JSON.stringify({ contains: [], may_contain: ['soy', 'gluten'] })]),
    );
    expect(same('ground flaxseed', 'chia seeds')).toEqual(
      new Set([JSON.stringify({ contains: [], may_contain: ['tree_nuts', 'soy'] })]),
    );
    // The almonds of the big US chains are packed beside milk, soy, sesame and wheat.
    expect(table.foods['whole almonds'].may_contain).toEqual([
      ...['peanuts', 'dairy', 'soy', 'sesame', 'gluten'],
    ]);
    for (const alike of [
      ['low-sodium beef broth', 'low-sodium chicken broth', 'low-sodium vegetable broth'],
      ['deli ham', 'deli turkey', 'pepperoni', 'cooked bacon', 'turkey breakfast sausage'],
      ['taco seasoning', 'fajita seasoning'],
      ['whole wheat tortilla', 'whole wheat tortillas'],
      ['cheddar', 'shredded cheddar', 'shredded mozzarella', 'part-skim ricotta', 'cottage cheese'],
    ])
      expect([alike[0], same(...alike).size]).toEqual([alike[0], 1]);
  });

  it('every dish with dry pasta, lentils, seeds or almonds says what their labels name beside it', () => {
    const missing = (line: RegExp, codes: string[]) =>
      naming((r) => {
        const said: string[] = [...r.contains, ...r.may_contain];
        return lineOf(r, line) && !codes.every((c) => said.includes(c));
      });
    const pasta =
      /pasta|\bziti\b|spaghetti(?! squash)|macaroni|fettuccine|lasagna noodles|couscous/;
    expect(missing(pasta, ['eggs', 'soy', 'gluten'])).toEqual([]);
    expect(missing(/egg noodles/, ['eggs', 'soy', 'gluten'])).toEqual([]);
    expect(missing(/lentils/, ['soy', 'gluten'])).toEqual([]);
    expect(missing(/ground flaxseed|chia seeds/, ['tree_nuts', 'soy'])).toEqual([]);
    expect(missing(/almonds/, ['peanuts', 'dairy', 'soy', 'sesame', 'gluten'])).toEqual([]);
  });

  it('a cup of shredded cheese weighs the same in every recipe', () => {
    const cups = recipes.flatMap((r) =>
      r.ingredients.flatMap((line) => {
        const { name, grams, quantity, unit } = readIngredientLine(line);
        if (!/^shredded (reduced-fat )?(cheddar|mozzarella)/.test(name) || !grams || !quantity)
          return [];
        const cup = (grams / quantity) * (unit === 'tbsp' ? 16 : 1);
        return Math.abs(cup - 113) <= 5 ? [] : [`${slug(r)}: ${line}`];
      }),
    );
    expect(cups).toEqual([]);
  });

  it('a cup of dry egg noodles is 38 g, the weight USDA gives for that food', () => {
    const noodles = recipes.flatMap((r) =>
      r.ingredients.flatMap((line) => {
        const { name, grams, quantity, unit } = readIngredientLine(line);
        if (!/egg noodles/.test(name) || !grams || !quantity || !/^cups?$/.test(unit ?? ''))
          return [];
        return [[slug(r), grams / quantity]];
      }),
    );
    expect(noodles).toEqual([
      ['beef-noodle-stew', 38],
      ['chicken-noodle-soup', 38],
      ['lemon-chicken-noodle-soup-with-kale', 38],
    ]);
  });

  it('dry pasta says so: whoever types "pasta" finds the dish', () => {
    const dry = /spaghetti(?! squash)|macaroni|fettuccine|lasagna noodles|tortellini|pasta/;
    const lines = recipes.flatMap((r) => r.ingredients.filter((l) => dry.test(l)));
    expect(lines.filter((l) => !/pasta/.test(l))).toEqual([]);
    expect(lines).toHaveLength(29);
  });

  it('a can or bag that is not drained weighs what it prints', () => {
    const lines = recipes.flatMap((r) => r.ingredients);
    const packed = lines.flatMap((line) => {
      const [, count, grams, ounces] =
        /^(\d+) (?:can|bag|jar)s? .*\((\d+) g\).*?, ([\d.]+) oz/.exec(line) ?? [];
      return !count || /drained/.test(line) ? [] : [{ line, off: +grams / (+count * +ounces) }];
    });
    expect(packed.length).toBeGreaterThan(20);
    expect(packed.filter(({ off }) => off < 27 || off > 30).map(({ line }) => line)).toEqual([]);
  });

  it('a cup of chickpeas weighs the same in every recipe, and the salad with avocado takes 2 cups', () => {
    const cups = recipes.flatMap((r) =>
      r.ingredients.flatMap((line) => {
        const { name, grams, quantity, unit } = readIngredientLine(line);
        if (!/chickpeas/.test(name) || !grams || !quantity || !/^cups?$/.test(unit ?? ''))
          return [];
        return [[slug(r), quantity, grams / quantity]];
      }),
    );
    expect(cups).toEqual([
      ['pesto-pita-pizza', 0.5, 164],
      ['chickpea-and-farro-bowl-with-feta-and-tomatoes', 1, 164],
      ['avocado-and-chickpea-salad', 2, 164],
      ['chickpea-salad-lunch-box', 0.5, 164],
    ]);
  });

  it('no recipe after the first 80 lists a food twice', () => {
    const twice = recipes.slice(80).filter((r) => {
      const names = r.ingredients.map((l) => readIngredientLine(l).name);
      return new Set(names).size !== names.length;
    });
    expect(twice.map(slug)).toEqual([]);
  });

  it('every source is one of the eight books or 23 single pages that library-recipes.sources.md names', () => {
    const by = /, (US Department of Veterans Affairs|National Heart, Lung, and Blood Institute)$/;
    const books = new Map<string, number>();
    for (const { source_name } of recipes) {
      // The credit line may put the name of a book in quotes, and say what we changed.
      const book = source_name?.replace(/, changed: [^"]+$/, '').replace(/^the book "(.+?)"/, '$1');
      if (book) books.set(book, (books.get(book) ?? 0) + 1);
    }
    const row = (first: string, second: string | number) =>
      new RegExp(`^\\| ${first} +\\| ${second} +\\|`, 'm').test(sources);
    const isBook = ([book, count]: [string, number]) => row(book.replace(by, ''), count);
    expect([...books.keys()].filter((name) => !by.test(name))).toEqual([]);
    expect([...books].filter(isBook)).toHaveLength(8);
    // A page of its own holds one recipe, and the file says which.
    const single = new Map([...books].filter((book) => !isBook(book)));
    const from = recipes.filter((r) =>
      [...single.keys()].some((page) => r.source_name?.startsWith(page)),
    );
    expect([single.size, from.length]).toEqual([23, 23]);
    const pageOf = (r: LibraryRecipe) => (r.source_name ?? '').split(', US Department')[0];
    expect(from.filter((r) => !row(r.title, pageOf(r))).map(slug)).toEqual([]);
  });

  it('the credit line of a dish that differs from the book says how', () => {
    const changed = recipes.filter((r) => /, changed: /.test(r.source_name ?? ''));
    expect(changed.map((r) => [slug(r), r.source_name?.split(', changed: ')[1]])).toEqual([
      ['skillet-pepperoni-pizza', 'pepperoni added, twice the cheese'],
      ['egg-salad-sandwich', 'one egg more, yogurt for half of the mayonnaise'],
      ['slow-cooker-ranch-pork-chops-and-potatoes', 'boneless pork chops'],
      ['split-pea-soup-with-ham', 'no bay leaf'],
      ['slow-cooker-chicken-rice-and-broccoli', 'boneless, skinless chicken thighs'],
      ['quinoa-enchilada-bake', 'lime juice in place of wedges'],
      ['stuffed-spaghetti-squash', 'four servings for two'],
      ['tater-tot-casserole', 'six servings for ten'],
      ['coconut-red-lentil-dal', 'coconut milk and water for light coconut milk'],
      ['black-bean-soup', 'yogurt for sour cream'],
      [
        'chickpea-tikka-masala',
        'a sauce of tomato, coconut milk and garam masala for the ready one',
      ],
      ['banana-bread-baked-oatmeal', 'six servings for four'],
      ['pressure-cooker-baked-beans', 'eight servings for six'],
      ['cowboy-caviar', 'canned corn for frozen'],
      ['sheet-pan-barbecue-pork-chops', 'paprika, garlic powder and pepper for steak seasoning'],
      ['vegetable-pad-thai', 'reduced-sodium soy sauce'],
      ['baked-sweet-potato-samosas', 'coconut milk for light coconut milk'],
      ['honey-baked-pears', 'dried thyme for fresh'],
      ['tuna-mac-and-cheese', 'four servings for two'],
      [
        'chicken-enchiladas',
        '12 bigger tortillas for 18 small ones, cheddar for the Mexican cheese',
      ],
      ['blueberry-mug-muffin', 'sugar for stevia'],
      ['maple-pecan-granola', '24 servings for 32'],
      ['scrambled-eggs-with-spinach-and-tomato', 'mozzarella for Oaxaca cheese, no seasoning mix'],
      ['french-toast', 'two servings for four'],
      ['cornbread', 'butter for margarine'],
      ['candied-yams', 'butter for margarine'],
      ['okra-and-tomatoes', 'five servings for ten'],
      ['peach-cobbler', 'butter for margarine'],
      ['sweet-potato-pie', 'eight slices for sixteen'],
      ['banana-pudding', 'pudding mix with sugar'],
      ['honey-flan', 'eggs for egg substitute'],
    ]);
  });

  it('the 41 that another author may have written stay out, under any title: no recipe has their book and page', () => {
    const section = /\n## Recipes that are out\n([^]*?)\n## /.exec(sources)?.[1] ?? '';
    const out = [...section.matchAll(/^\| (.+?) +\| (.+?) +\| (\d+) +\|/gm)];
    const pages = out.map(([, , book, page]) => `${book} p. ${page}`);
    expect([out.length, new Set(pages).size]).toEqual([41, 41]);
    const from = recipes.map(
      (r) => `${r.source_name?.split(', US Department')[0]} p. ${r.source_page}`,
    );
    expect(recipes.filter((_, i) => pages.includes(from[i])).map(slug)).toEqual([]);
    // Book and page are written as the recipes write them: the same words find a dish that is here.
    expect(from.filter((page) => page.startsWith('Garden to Table, 2021 p. '))).toHaveLength(22);
  });

  it("a recipe without a book is one of our own or of the coach's collection, and the sources say so by its title", () => {
    const own = recipes.filter((r) => r.source_name === null).map((r) => r.title);
    const titles = (head: string, row: RegExp) => {
      const section = sources.split(`\n## ${head}\n`)[1]?.split('\n## ')[0] ?? '';
      return [...section.matchAll(row)].map(([, title]) => title);
    };
    const ours = titles('Our own recipes', /^- (.+?):/gm);
    const coach = titles("From the coach's own collection", /^- (.+)$/gm);
    expect([ours.length, coach.length]).toEqual([63, 221]);
    expect([...ours, ...coach]).toEqual(own);
  });

  it('a name that says high protein or fiber keeps it: 20 g a meal, 10 g a snack, 6 g of fiber', () => {
    const empty = (r: LibraryRecipe) =>
      (/high-protein/i.test(r.title) && r.protein < (r.meal === 'snack' ? 10 : 20)) ||
      (/high-fiber/i.test(r.title) && r.fiber < 6);
    expect(naming(empty)).toEqual([]);
    expect(naming((r) => /high-(protein|fiber)/i.test(r.title)).length).toBeGreaterThan(5);
  });
});
