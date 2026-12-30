/**
 * FIX-1343-4: one reading of a word. The word search asks Postgres for the root of each word; the rule that says which row
 * stands first (src/food/food.service.ts holdsEveryWord) takes it with wordRoot (src/food/food-word-root.ts). Every word of
 * the food lists the repo has, and of the searches two reviewers wrote down, is held against Postgres at once:
 *   W1 each list is whole, so a list that is empty or cut short cannot pass as "no word differs";
 *   W2 the words Postgres drops are among the small words the service knows;
 *   W3 two words are one for the rule exactly when they are one for Postgres, but for the words KEPT_AS_WRITTEN names, and
 *      each of those makes a difference;
 *   W4 the root is the one Postgres writes, letter by letter.
 * The words are read from their own files when the test runs; no copy of them is written down. The database needs no food in
 * it. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { readFileSync } from 'fs';
import { join } from 'path';
import { gunzipSync } from 'zlib';
import { PrismaClient } from '@prisma/client';
import { SMALL_WORDS } from '../../src/food/food.service';
import { STORE_BRANDS } from '../../src/food/food-stores';
import { KEPT_AS_WRITTEN, wordRoot } from '../../src/food/food-word-root';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('food-word-root-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

interface Named {
  name: string;
  brand?: string | null;
}
const file = (path: string) => readFileSync(join(__dirname, '..', '..', path));
const json = (path: string) => JSON.parse(file(path).toString());
/** The rows of a gzipped list; its first line says what the list is. */
const list = (path: string): Named[] =>
  gunzipSync(file(path))
    .toString()
    .split('\n')
    .slice(1)
    .filter(Boolean)
    .map((line) => JSON.parse(line));
const names = (rows: Named[]) => rows.map((r) => `${r.name} ${r.brand ?? ''}`);
const typed = (rows: { typed: string }[]) => rows.map((r) => r.typed);

/** Where the words come from, and the least number of different words each must give (near nine tenths of what it has). */
const SOURCES: [name: string, least: number, texts: () => string[]][] = [
  ['the built-in foods', 100, () => names(json('prisma/data/seed-foods.json'))],
  ['the shared catalog', 2500, () => names(list('prisma/data/usda-foods.jsonl.gz'))],
  [
    'the list fixture',
    2800,
    () => names(list('test/fixtures/brand-foods-search/list-rows.jsonl.gz')),
  ],
  ['the plain searches', 110, () => typed(json('test/food-score/foods.json').rows)],
  ["the food bar's searches", 95, () => typed(json('test/food-score/bar/rows.json').rows)],
  ['the stores', 8, () => STORE_BRANDS.flatMap((s) => [...s.names, s.brand])],
  [
    "the reviewers' searches",
    110,
    () => json('test/fixtures/brand-foods-search/typed-searches.json'),
  ],
  // FOOD-RANK-BE: two words no list has, whose roots a reviewer asked about.
  ['words by hand', 2, () => ['arsenic', 'relative']],
];
/** The words of a text as holdsEveryWord reads a name: small letters, no accents, runs of letters and digits. */
const wordsOf = (texts: string[]) =>
  new Set(
    texts.flatMap(
      (t) =>
        t
          .normalize('NFD')
          .replace(/\p{M}/gu, '')
          .toLowerCase()
          .match(/[\p{L}\p{N}]+/gu) ?? [],
    ),
  );

(DB_URL ? describe : describe.skip)('one reading of a word: the rule and Postgres', () => {
  const words = new Map(SOURCES.map(([name, , texts]) => [name, wordsOf(texts())]));
  /** The root Postgres gives each word, and the words it drops. */
  const roots = new Map<string, string>();
  const dropped: string[] = [];

  beforeAll(async () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const all = [...new Set([...words.values()].flatMap((s) => [...s]))].sort();
    const rows = await prisma.$queryRaw<{ w: string; root: string | null }[]>`
      SELECT w, (tsvector_to_array(to_tsvector('english', w)))[1] AS root FROM unnest(${all}::text[]) w`;
    await prisma.$disconnect();
    for (const { w, root } of rows) {
      if (root === null) dropped.push(w);
      else roots.set(w, root);
    }
  }, 60_000);

  /** The entry of KEPT_AS_WRITTEN that names this word. */
  const keptBy = (w: string) =>
    KEPT_AS_WRITTEN.find((k) => (k.ending ? w.endsWith(k.word) : w === k.word));
  const together = (list: Iterable<string>, by: (w: string) => string) => {
    const groups = new Map<string, string[]>();
    for (const w of list) groups.set(by(w), [...(groups.get(by(w)) ?? []), w]);
    return [...groups.values()];
  };
  /** The groups of words that are one by `one` and more than one by `other`, each in the parts `other` makes of it. */
  const parted = (one: (w: string) => string, other: (w: string) => string) =>
    together(roots.keys(), one)
      .map((group) => together(group, other))
      .filter((parts) => parts.length > 1);
  /** "dried | dry": one line for each group. */
  const shown = (groups: string[][][]) =>
    groups.map((parts) => parts.map((part) => part.join(' ')).join(' | '));
  const byPostgres = (w: string) => roots.get(w) ?? '';

  it.each(SOURCES)('W1 %s: at least %d different words', (name, least) => {
    expect(words.get(name)?.size).toBeGreaterThanOrEqual(least);
  });

  it('W2 every word Postgres drops is a small word of the service', () => {
    expect(dropped.length).toBeGreaterThan(50);
    expect(dropped.filter((w) => !SMALL_WORDS.has(w))).toEqual([]);
  });

  it('W3 two words are one for the rule exactly when they are one for Postgres, but for the words kept as written', () => {
    const forPostgres = parted(byPostgres, wordRoot);
    const apart = (part: string[]) => part.every(keptBy);
    expect({
      'one for Postgres, more than one for the rule': shown(
        forPostgres.filter((parts) => parts.filter((part) => !apart(part)).length > 1),
      ),
      'one for the rule, more than one for Postgres': shown(parted(wordRoot, byPostgres)),
      'kept as written, though it makes no difference': KEPT_AS_WRITTEN.filter(
        (k) => !forPostgres.some((parts) => parts.some((p) => apart(p) && keptBy(p[0]) === k)),
      ).map((k) => k.word),
    }).toEqual({
      'one for Postgres, more than one for the rule': [],
      'one for the rule, more than one for Postgres': [],
      'kept as written, though it makes no difference': [],
    });
  });

  it('W3b these words are kept as written, also with an s behind them, and no other', () => {
    expect(KEPT_AS_WRITTEN.map((k) => k.word).sort()).toEqual([
      'fried',
      'grainful',
      'icee',
      'oatly',
      'solely',
      'wonderful',
    ]);
    const brands = KEPT_AS_WRITTEN.filter((k) => !k.ending).map((k) => k.word);
    expect(brands.map((w) => wordRoot(`${w}s`))).toEqual(brands);
  });

  it('W4 the root is the one Postgres writes', () => {
    const other = [...roots].filter(([w, root]) => !keptBy(w) && wordRoot(w) !== root);
    expect(other.map(([w, root]) => `${w}: ${wordRoot(w)}, not ${root}`)).toEqual([]);
  });
});
