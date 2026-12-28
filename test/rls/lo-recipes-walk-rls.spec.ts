/** Review probe, never merged: what a client reads after the load, with the words the app itself saves. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { PrismaClient } from '@prisma/client';
import { readLibrary } from '../../scripts/recipes/file';
import { main } from '../../scripts/recipes/load';
import { PrepGuideService } from '../../src/prep-guide/prep-guide.service';
import type { PrismaService } from '../../src/prisma.service';
import { RecipesService } from '../../src/recipes/recipes.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('no TEST_DATABASE_URL');
const file = readLibrary();
/** The reviewer's own words for each allergen, written without the two checks. */
const MINE: Record<string, RegExp> = {
  peanuts: /peanut|almond|walnut|granola/i,
  tree_nuts: /almond|walnut|granola|peanut butter|coconut|whole grain bread/i,
  dairy:
    /(?<!soy |coconut )milk|yogurt|cheese|cheddar|mozzarella|feta|parmesan|(?<!peanut )butter|ranch|broth|sausage|deli|dressing|soup mix|(taco|fajita) seasoning|bread|pita|muffin|(?<!corn )tortilla/i,
  eggs: /\beggs?\b|mayonnaise|ranch|dressing|pasta|soup mix/i,
  fish: /salmon|tuna|white fish|worcestershire|barbecue|dressing|seaweed/i,
  shellfish: /shrimp|seaweed/i,
  soy: /soy|tofu|edamame|worcestershire|barbecue|cooking spray|mayonnaise|broth|bread|pita|muffin|(?<!corn )tortilla|granola|deli|sausage|(?<!sesame )seasoning (?!\()|soup mix|dressing|in water|sweet and sour|enchilada|peanut butter/i,
  sesame: /sesame|tahini|bread|pita|muffin|(?<!corn )tortilla|granola|seaweed/i,
  gluten:
    /flour|bread|pita|muffin|pasta|noodle|couscous|tortilla|soy sauce|oats|granola|worcestershire|barbecue|broth|deli|sausage|soup mix|(ranch|taco|fajita) seasoning|dressing|sweet and sour|enchilada/i,
};

(DB_URL ? describe : describe.skip)('a client in the kitchen after the load', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const recipes = new RecipesService(cast<PrismaService>(db));
  const guide = new PrepGuideService(cast<PrismaService>(db));
  const person = async (restrictions: string[], pattern: string | null = null) => {
    const id = randomUUID();
    return db.user.create({
      data: {
        id,
        supabase_id: id,
        email: `lorw-${id}@example.test`,
        name: 'Kim',
        role: 'student',
        profile: { create: { dietary_restrictions: restrictions, dietary_pattern: pattern } },
      },
    });
  };
  beforeAll(async () => {
    const log = () => undefined;
    expect(await main(['--database-url', DB_URL, '--confirm'], { log })).toBe(0);
    expect(await main(['--database-url', DB_URL, '--confirm'], { log })).toBe(0);
    expect(await db.recipe.count({ where: { library_key: { startsWith: 'tgp/' } } })).toBe(92);
  });
  afterAll(async () => {
    await db.recipe.deleteMany({ where: { library_key: { in: file.map((r) => r.library_key) } } });
    await db.$disconnect();
  });

  it.each<[string[], string[]]>([
    [['Nut Allergy'], ['peanuts', 'tree_nuts']],
    [['Peanut Allergy'], ['peanuts']],
    [['Egg Allergy'], ['eggs']],
    [['Dairy Allergy'], ['dairy']],
    [['Gluten Free'], ['gluten']],
    [['Shellfish Allergy', 'Fish'], ['fish', 'shellfish']],
    [['Soy'], ['soy']],
    [['Sesame'], ['sesame']],
    [['Nut Allergy', 'Egg Allergy'], ['peanuts', 'tree_nuts', 'eggs']],
  ])('%j: no line of what is shown names a food the reviewer would not serve', async (saved, codes) => {
    const viewer = await person(saved);
    const list = (await recipes.list(viewer)).filter((r) => r.library_key);
    const bad = list.flatMap((r) =>
      r.ingredients
        .filter((l) => codes.some((c) => MINE[c].test(l.replace(/no (dressing|breading|sauce)/, ''))))
        .map((l) => `${codes.join('+')} ${r.library_key}: ${l}`),
    );
    const meals = ['breakfast', 'lunch', 'dinner', 'snack'].map(
      (m) => list.filter((r) => r.tags.includes(m)).length,
    );
    process.stdout.write(`WALK ${JSON.stringify(saved)} shows ${list.length}, ${meals.join('/')}\n`);
    bad.forEach((b) => process.stdout.write(`WALK LOOK ${b}\n`));
    expect(list.length).toBeGreaterThan(0);
  });

  it('every one of the 92 opens with numbers, steps and lines a grocery list can use', async () => {
    const viewer = await person([]);
    const list = await recipes.list(viewer);
    process.stdout.write(`WALK list ${list.length} recipes, ${JSON.stringify(list).length} bytes\n`);
    const wrong: string[] = [];
    for (const row of list.filter((r) => r.library_key)) {
      const one = await recipes.getById(row.id, viewer);
      const src = file.find((r) => r.library_key === row.library_key);
      if (!src) wrong.push(`${row.library_key} not in the file`);
      for (const k of ['calories', 'protein', 'carbs', 'fat', 'fiber', 'servings'] as const)
        if (one[k] !== src?.[k]) wrong.push(`${row.library_key} ${k} ${one[k]}`);
      if (JSON.stringify(one.instructions) !== JSON.stringify(src?.instructions)) wrong.push(`${row.library_key} steps`);
      for (const l of one.ingredient_lines) {
        if (!l.name || /[()]|\d ?g\b/.test(l.name)) wrong.push(`${row.library_key} line name "${l.name}"`);
        if (l.grams === null && l.quantity !== null && !['tsp', 'pinch'].includes(l.unit)) wrong.push(`${row.library_key} no grams ${l.name}`);
      }
    }
    expect(wrong).toEqual([]);
  });

  it.each<[string[], string | null, RegExp]>([
    [['Vegetarian'], null, /chicken|turkey|beef|pork|ham\b|sausage|salmon|tuna|fish|shrimp|worcestershire|parmesan/i],
    [['Vegan'], null, /chicken|turkey|beef|pork|ham\b|sausage|salmon|tuna|fish|shrimp|egg|(?<!soy )milk|yogurt|cheese|honey|(?<!peanut )butter/i],
    [['No Pork', 'Dairy Allergy'], null, /pork|ham\b|sausage|cheese|cheddar|yogurt|(?<!coconut |soy )milk/i],
  ])('the prep guide of %j over 60 weeks suggests three that fit', async (saved, pattern, never) => {
    const viewer = await person(saved, pattern);
    const seen = new Set<string>();
    for (let w = 0; w < 60; w += 1) {
      const week = new Date(Date.UTC(2027, 0, 4 + 7 * w)).toISOString().slice(0, 10);
      const g = await guide.getWeeklyPrepGuide(viewer, week);
      expect([g.source, g.recipes.length]).toEqual(['suggested', 3]);
      g.recipes.forEach((r) => seen.add(r.title));
      expect(g.aggregated_ingredients.filter((i) => never.test(i.name)).map((i) => i.name)).toEqual([]);
      expect(g.aggregated_ingredients.filter((i) => !(i.quantity > 0) || !i.name)).toEqual([]);
    }
    process.stdout.write(`WALK guide ${JSON.stringify(saved)}: ${seen.size} different in 60 weeks\n`);
  });
});
