/** LO lens, growth-project-backend#1370 round 1: the search as a client reads it, before and after, and the load twice. */
import { randomUUID } from 'crypto';
import { mkdtempSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { gunzipSync, gzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { main } from '../../scripts/load-brand-foods';
import { loadUsdaFoods, parseUsdaFoods } from '../../scripts/load-usda-foods';
import { FoodService, type FoodResult } from '../../src/food/food.service';
import type { PrismaService } from '../../src/prisma.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo-1370-r1: CI=true but no TEST_DATABASE_URL');
const ROOT = join(__dirname, '..', '..');
const AFTER = join(ROOT, 'test/fixtures/lo-1370-r1/after.jsonl.gz');
const json = (p: string) => JSON.parse(readFileSync(p, 'utf8'));
const out: string[] = [];

const TYPED = ['core power', 'core power elite vanilla', 'core power elite chocolate', 'core power elite', 'core power 42g', 'core power 42', 'core power 26g', 'core power chocolate', 'core power vanilla',
  'fairlife nutrition plan chocolate', 'fairlife nutrition plan', 'fairlife protein shake', 'fairlife', 'fairlife core power', 'premier protein chocolate shake', 'premier protein vanilla shake', 'premier protein',
  'fairlife 2% milk', 'fairlife chocolate milk', 'chocolate milk', 'muscle milk', 'chobani vanilla greek yogurt', 'chobani', 'greek yogurt', 'quest protein bar', 'quest cookies and cream', 'kirkland protein bar', 'costco protein bar',
  'protein bar', 'protein shake', 'ground turkey', 'tortilla', 'whole milk', 'gatorade'];

(DB_URL ? describe : describe.skip)('LO 1370', () => {
  let prisma: PrismaClient;
  let spy: jest.SpyInstance;
  beforeAll(async () => {
    prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const seeds: Record<string, unknown>[] = json(join(ROOT, 'prisma', 'data', 'seed-foods.json'));
    await prisma.foodItem.createMany({
      data: seeds.map(({ brand, food_category, tags, ...food }) => ({
        ...stub<{ name: string; calories: number; protein_g: number; carbs_g: number }>(food),
        ...stub<{ fat_g: number; serving_size_grams: number; serving_description: string }>(food),
        brand_or_restaurant: stub<string | null>(brand),
        category: 'generic' as const,
        tags: [...stub<string[]>(tags ?? []), `category:${String(food_category)}`, 'seed:common-foods'],
        search_aliases: [],
        nutrient_basis: 'PER_100G' as const,
      })),
    });
    await loadUsdaFoods(prisma, parseUsdaFoods(readFileSync(join(ROOT, 'prisma', 'data', 'usda-foods.jsonl.gz'))));
    process.env.USDA_API_KEY = 'lo-1370-refused';
    spy = jest.spyOn(globalThis, 'fetch').mockImplementation(async () => new Response('{}', { status: 429 }));
  }, 120_000);
  afterAll(async () => {
    spy?.mockRestore();
    await prisma?.$disconnect();
    process.stdout.write(`${out.map((l) => `LO ${l}`).join('\n')}\n`);
  });

  /** As the phone writes a row (FoodSearchView foodRowFacts): brand, portion, protein; calories. */
  const phone = (f: FoodResult) => {
    const label = (f as unknown as { label_serving?: boolean }).label_serving === true;
    const k = label ? Number(f.serving_size_grams) / 100 : 1;
    return `${[f.brand_or_restaurant, label ? f.serving_description : '100 g', `${Math.round(Number(f.protein_g) * k)} g protein`].filter(Boolean).join(', ')}; ${Math.round(Number(f.calories) * k)}`.replace(/\u00a0/g, ' ');
  };
  async function ask() {
    const found = new Map<string, string[]>();
    for (const typed of TYPED) {
      const r = await new FoodService(stub<PrismaService>(prisma)).search(typed, 50, randomUUID());
      found.set(typed, r.results.slice(0, 6).map((f) => `${f.name.slice(0, 60)} | ${phone(f)}`));
    }
    return found;
  }
  async function load(file: string, flag: string) {
    const lines: string[] = [];
    const code = await main(['node', 'load', file, '--database-url', DB_URL as string, flag], undefined, (l) => lines.push(l));
    out.push(`load ${flag}: exit ${code}: ${lines.slice(-2).join(' / ')}`);
    return code;
  }

  it('before, after, and the load twice', async () => {
    const [first, ...rows] = gunzipSync(readFileSync(AFTER)).toString('utf8').trimEnd().split('\n');
    const today = new Set(json(join(ROOT, 'test/fixtures/lo-1370-r1/keys.json')) as string[]);
    const before = join(mkdtempSync(join(tmpdir(), 'lo-')), 'before.jsonl.gz');
    writeFileSync(before, gzipSync([first, ...rows.map((l) => {
      const r = JSON.parse(l);
      return today.has(r.source_key) ? JSON.stringify({ ...r, serving_description: null, serving_size_grams: null }) : l;
    })].join('\n') + '\n'));
    expect(await load(before, '--confirm')).toBe(0);
    const was = await ask();
    expect(await load(AFTER, '--dry-run')).toBe(0);
    expect(await load(AFTER, '--confirm')).toBe(0);
    const is = await ask();
    expect(await load(AFTER, '--confirm')).toBe(0);
    for (const typed of TYPED) {
      const b = was.get(typed) ?? [];
      const a = is.get(typed) ?? [];
      out.push(`== ${typed}`);
      for (let i = 0; i < Math.max(a.length, b.length); i += 1)
        out.push(`${i + 1} ${b[i] === a[i] ? `the same: ${a[i]}` : `${b[i]}  =>  ${a[i]}`}`);
    }
  }, 300_000);
});
