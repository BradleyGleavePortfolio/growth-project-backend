/**
 * BRAND-TABLE-BE: scripts/load-brand-foods.ts and src/brand-foods/ on the replayed migration chain (rls-live-tests,
 * a superuser copy of rls_replay; only this test database is ever loaded). The loader runs as an operator runs it,
 * in its own process through ts-node transpile-only, with --database-url pointed at this database.
 *   L1 the fixture (two rows share a name and brand under two source keys): every row in, one compared field for field;
 *   L2 a second run changes 0 rows (each row's xmin is the same);
 *   L5 a row whose calories changed in the file is updated, and nothing else is;
 *   L3 a bad last line of a large file: exit 1 naming it, nothing written;
 *   L4 --dry-run writes nothing and says what it would add;
 *   L6 two loads at once add each row once;
 *   S1 the word search: a brand and name match ranks first; quotes, colons and emoji are only words;
 *   S2 the barcode lookup: a leading-zero barcode finds its row, in any zero-padded form;
 *   S3 both reads on the CI-size set (100,000 generated rows) inside the bound CONTRACT names, EXPLAIN on the indexes;
 *   Z1 the table's and each index's bytes per 10,000 rows, projected to 1,000,000 (printed; asserts only that it
 *      measured).
 * The loader and the read are loaded by a path resolved at run time, so this file compiles before they exist.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { spawn } from 'child_process';
import { join } from 'path';
import { Prisma, PrismaClient } from '@prisma/client';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import {
  BrandListRow,
  brandListText,
  fixtureLines,
  fixtureRows,
  generatedRows,
  writeGz,
} from '../fixtures/brand-table-be/brand-list';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('brand-foods-load-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

const ROOT = join(__dirname, '..', '..');
const LOADER = 'scripts/load-brand-foods.ts';
const STEP_MS = 300_000;
const CI_ROWS = 100_000;
/** CONTRACT's bound for both reads on the CI-size set, in ms (median and slowest of 20 runs after one warm-up). */
const BOUND = { word: { median: 100, max: 500 }, barcode: { median: 10, max: 100 } };

const HUNDRED_GRAMS = '100 g';

interface Run {
  code: number | null;
  out: string;
}

/** Runs the loader in its own process, as an operator does. Never given DATABASE_URL: only --database-url. */
function load(args: string[]): Promise<Run> {
  return new Promise((resolve) => {
    const child = spawn('node', ['-r', 'ts-node/register/transpile-only', LOADER, ...args], {
      cwd: ROOT,
      env: { ...process.env, DATABASE_URL: '', DIRECT_URL: '' },
    });
    let out = '';
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (out += d.toString()));
    const timer = setTimeout(() => child.kill('SIGKILL'), STEP_MS - 10_000);
    child.on('close', (code) => {
      clearTimeout(timer);
      // eslint-disable-next-line no-console
      console.log(
        `load ${args[0].replace(/^.*\//, '')} ${args.slice(3).join(' ')}: exit ${code}\n${out.trim()}`,
      );
      resolve({ code, out });
    });
  });
}

interface BrandFood {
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
  serving_description: string;
  serving_size_grams: number;
  source_file_date: string;
}
interface ReadModule {
  searchBrandFoods(db: PrismaClient, text: string, limit?: number): Promise<BrandFood[]>;
  findBrandFoodByBarcode(db: PrismaClient, code: string): Promise<BrandFood | null>;
  brandWordSearchStatement(text: string, limit?: number): Prisma.Sql | null;
  brandBarcodeStatement(code: string): Prisma.Sql | null;
}
const read = (): ReadModule =>
  require(join(ROOT, 'src/brand-foods/brand-foods.read')) as ReadModule;

/** The row the table should hold for a list row: energy_from is read, not stored; a null serving is 100 g. */
const stored = (r: BrandListRow): BrandFood => ({
  source_key: r.source_key,
  barcode: r.barcode,
  name: r.name,
  brand: r.brand,
  category: r.category,
  calories: r.calories,
  protein_g: r.protein_g,
  carbs_g: r.carbs_g,
  fat_g: r.fat_g,
  saturated_fat_g: r.saturated_fat_g,
  fiber_g: r.fiber_g,
  sugar_g: r.sugar_g,
  sodium_mg: r.sodium_mg,
  serving_description: r.serving_description ?? HUNDRED_GRAMS,
  serving_size_grams: r.serving_size_grams ?? 100,
  source_file_date: r.source_file_date,
});

(DB_URL ? describe : describe.skip)(
  'BRAND-TABLE-BE: the loader and the read on a test database',
  () => {
    const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
    const confirm = (file: string) => [file, '--database-url', DB_URL, '--confirm'];
    const fixture = fixtureRows();
    let fixtureFile = '';
    let database = '';

    /** Every row with its xmin: a row a run rewrote, even with the same values, shows a new xmin. */
    const snapshot = () =>
      prisma.$queryRaw<{ source_key: string; xmin: string; row: string }[]>`
      SELECT b."source_key", b.xmin::text AS xmin, row_to_json(b)::text AS row FROM "brand_foods" b ORDER BY 1`;
    const rowOf = async (key: string) =>
      (
        await prisma.$queryRaw<BrandFood[]>`
        SELECT "source_key", "barcode", "name", "brand", "category", "calories", "protein_g", "carbs_g", "fat_g",
               "saturated_fat_g", "fiber_g", "sugar_g", "sodium_mg", "serving_description", "serving_size_grams",
               to_char("source_file_date", 'YYYY-MM-DD') AS "source_file_date"
        FROM "brand_foods" WHERE "source_key" = ${key}`
      )[0];
    const count = async () =>
      (await prisma.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM "brand_foods"`)[0].n;
    const loaded = (out: string) =>
      /^\[brand-foods\] loaded: (\d+) inserted, (\d+) updated, (\d+) unchanged /m.exec(out);

    beforeAll(async () => {
      fixtureFile = writeGz('fixture.jsonl.gz', fixtureLines().join('\n') + '\n');
      database = (await prisma.$queryRaw<{ db: string }[]>`SELECT current_database() AS db`)[0].db;
    });
    afterAll(() => prisma.$disconnect());

    it(
      'L1 the fixture: every row in, the two that share a name and brand under two source keys both; one row field for field',
      async () => {
        const r = await load(confirm(fixtureFile));
        expect(r.code).toBe(0);
        expect(r.out).toMatch(new RegExp(`^\\[brand-foods\\] database: ${database}$`, 'm'));
        expect(r.out).toMatch(
          /^\[brand-foods\] brand_foods before: 0 rows, \d+ table bytes, \d+ index bytes$/m,
        );
        expect(loaded(r.out)?.slice(1)).toEqual([String(fixture.length), '0', '0']);
        expect(r.out).toMatch(
          new RegExp(`^\\[brand-foods\\] brand_foods after: ${fixture.length} rows, `, 'm'),
        );
        expect(r.out).not.toContain(DB_URL);
        const keys = (await snapshot()).map((s) => s.source_key);
        expect(keys).toEqual(fixture.map((f) => f.source_key).sort());
        const twins = fixture.filter(
          (f) => f.name === 'Plain Greek Yogurt' && f.brand === 'Brightfield',
        );
        expect(twins.map((t) => t.source_key)).toEqual([
          'usda-branded:2000001',
          'off:0041234500024',
        ]);
        for (const t of twins) expect(await rowOf(t.source_key)).toEqual(stored(t));
        expect((await rowOf('off:0041234500024')).serving_description).toBe(HUNDRED_GRAMS);
      },
      STEP_MS,
    );

    it(
      'L2 a second run of the same file changes 0 rows',
      async () => {
        const before = await snapshot();
        const r = await load(confirm(fixtureFile));
        expect(r.code).toBe(0);
        expect(loaded(r.out)?.slice(1)).toEqual(['0', '0', String(fixture.length)]);
        expect(await snapshot()).toEqual(before);
      },
      STEP_MS,
    );

    it(
      'L5 a row whose calories changed in the file is updated; no other row is touched',
      async () => {
        const changed = fixture.map((f) =>
          f.source_key === 'usda-branded:2000004' ? { ...f, calories: f.calories + 11 } : f,
        );
        const before = await snapshot();
        const r = await load(confirm(writeGz('changed.jsonl.gz', brandListText(changed))));
        expect(r.code).toBe(0);
        expect(loaded(r.out)?.slice(1)).toEqual(['0', '1', String(fixture.length - 1)]);
        const after = await snapshot();
        expect(after.filter((s) => s.source_key !== 'usda-branded:2000004')).toEqual(
          before.filter((s) => s.source_key !== 'usda-branded:2000004'),
        );
        expect((await rowOf('usda-branded:2000004')).calories).toBe(151);
        const back = await load(confirm(fixtureFile));
        expect(loaded(back.out)?.slice(1)).toEqual(['0', '1', String(fixture.length - 1)]);
        expect((await rowOf('usda-branded:2000004')).calories).toBe(140);
      },
      STEP_MS,
    );

    it(
      'L3 a bad last line of a large file: exit 1 naming it, nothing written',
      async () => {
        const rows = generatedRows(1500);
        const bad = JSON.stringify({ ...rows[0], source_key: 'off:77', calories: 'lots' });
        const before = await snapshot();
        const r = await load(confirm(writeGz('bad-last.jsonl.gz', brandListText(rows, [bad]))));
        expect(r.code).toBe(1);
        expect(r.out).toMatch(/^\[brand-foods\] FAILED: line 1502: /m);
        expect(r.out).not.toMatch(/^\[brand-foods\] loaded: /m);
        expect(await snapshot()).toEqual(before);
      },
      STEP_MS,
    );

    it(
      'L4 --dry-run writes nothing and says what it would add',
      async () => {
        const before = await snapshot();
        const fresh = await load([
          writeGz('dry.jsonl.gz', brandListText(generatedRows(1000))),
          '--database-url',
          DB_URL,
          '--dry-run',
        ]);
        expect(fresh.code).toBe(0);
        expect(fresh.out).toMatch(
          /^\[brand-foods\] dry run: 1000 new, 0 already in brand_foods; would add about \d+ bytes \(.+\); nothing written$/m,
        );
        expect(fresh.out).not.toMatch(/^\[brand-foods\] loaded: /m);
        const again = await load([fixtureFile, '--database-url', DB_URL, '--dry-run']);
        expect(again.code).toBe(0);
        expect(again.out).toMatch(
          new RegExp(
            `^\\[brand-foods\\] dry run: 0 new, ${fixture.length} already in brand_foods; would add about 0 bytes`,
            'm',
          ),
        );
        expect(await snapshot()).toEqual(before);
      },
      STEP_MS,
    );

    it(
      'L6 two loads at once add each row once',
      async () => {
        await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
        const [a, b] = await Promise.all([load(confirm(fixtureFile)), load(confirm(fixtureFile))]);
        expect([a.code, b.code]).toEqual([0, 0]);
        const inserted = [a, b].map((x) => Number(loaded(x.out)?.[1]));
        expect(inserted.sort()).toEqual([0, fixture.length]);
        expect(await count()).toBe(fixture.length);
      },
      STEP_MS,
    );

    describe('S1 and S2 over the fixture', () => {
      const keysFor = async (typed: string) =>
        (await read().searchBrandFoods(prisma, typed)).map((r) => r.source_key);

      it('S1 a brand and name match ranks first: the brand counts as much as the name', async () => {
        const rows = await read().searchBrandFoods(prisma, 'brightfield greek yogurt');
        expect(rows.map((r) => r.source_key)).toEqual([
          'off:0041234500024',
          'usda-branded:2000001',
          'usda-branded:2000003',
        ]);
        expect(rows[1]).toEqual(
          stored(fixture.find((f) => f.source_key === 'usda-branded:2000001')!),
        );
        expect(await keysFor('clearbrook')).toEqual(['usda-branded:2000008']);
        expect(await keysFor('hillcrest jam')).toEqual(['off:5012345678900']);
      });

      it('S1 the last word also matches as the start of a word; every word must match', async () => {
        expect(await keysFor('chick')).toEqual(['usda-branded:2000004']);
        expect(await keysFor('valley chicken strip')).toEqual(['usda-branded:2000004']);
        expect(await keysFor('greek chicken')).toEqual([]);
      });

      it.each([
        [
          `"Brightfield": greek 🥛 yogurt`,
          ['off:0041234500024', 'usda-branded:2000001', 'usda-branded:2000003'],
        ],
        ['peanut butter: "crunchy"', ['off:0083456700019']],
        [
          'yogurt:* & brightfield | !',
          ['off:0041234500024', 'usda-branded:2000001', 'usda-branded:2000003'],
        ],
        ['🍓 strawberry', ['off:5012345678900']],
        [`'; DROP TABLE "brand_foods"; --`, []],
        ['%_%', []],
        ['the of and', []],
        ['', []],
      ])('S1 %s: quotes, colons, emoji and operators are only words', async (typed, keys) => {
        expect(await keysFor(typed)).toEqual(keys);
        expect(await count()).toBe(fixture.length);
      });

      it.each([
        ['0041234500017', 'usda-branded:2000001'],
        ['041234500017', 'usda-branded:2000001'],
        ['41234500017', 'usda-branded:2000001'],
        ['00041234500017', 'usda-branded:2000001'],
        ['0041234500031', 'usda-branded:2000003'],
        ['041234500031', 'usda-branded:2000003'],
        ['0000000412347', 'usda-branded:2000008'],
        ['412347', 'usda-branded:2000008'],
        ['5012345678900', 'off:5012345678900'],
        [' 0041234500024 ', 'off:0041234500024'],
        ['0041234599999', null],
        ['abc', null],
        ['', null],
      ])('S2 barcode %s finds %s', async (code, key) => {
        const row = await read().findBrandFoodByBarcode(prisma, code);
        expect(row?.source_key ?? null).toBe(key);
        if (row) expect(row).toEqual(stored(fixture.find((f) => f.source_key === key)!));
      });
    });

    describe('S3 and Z1 on the CI-size set', () => {
      const rows = generatedRows(CI_ROWS);
      const timeOf = async (fn: () => Promise<unknown>) => {
        await fn();
        const ms: number[] = [];
        for (let i = 0; i < 20; i += 1) {
          const t0 = process.hrtime.bigint();
          await fn();
          ms.push(Number(process.hrtime.bigint() - t0) / 1e6);
        }
        ms.sort((x, y) => x - y);
        return { median: (ms[9] + ms[10]) / 2, max: ms[19] };
      };
      const explain = async (statement: Prisma.Sql | null) => {
        if (!statement) throw new Error('no statement to explain');
        const plan = await prisma.$queryRaw<Record<string, string>[]>(
          Prisma.sql`EXPLAIN (ANALYZE, BUFFERS) ${statement}`,
        );
        return plan.map((p) => Object.values(p)[0]).join('\n');
      };

      it(
        `the CI-size set (${CI_ROWS} generated rows) loads in one run`,
        async () => {
          await prisma.$executeRawUnsafe('TRUNCATE "brand_foods"');
          const r = await load(confirm(writeGz('ci-size.jsonl.gz', brandListText(rows))));
          expect(r.code).toBe(0);
          expect(loaded(r.out)?.slice(1)).toEqual([String(CI_ROWS), '0', '0']);
          await prisma.$executeRawUnsafe('VACUUM ANALYZE "brand_foods"');
          expect(await count()).toBe(CI_ROWS);
        },
        STEP_MS,
      );

      it('Z1 the size figures for #ALM-D93: bytes per 10,000 rows, projected to 1,000,000', async () => {
        const sizes = await prisma.$queryRaw<{ name: string; bytes: number }[]>`
        SELECT 'table (heap, TOAST and maps)' AS name, pg_table_size('brand_foods')::float8 AS bytes
        UNION ALL
        SELECT i.indexrelid::regclass::text, pg_relation_size(i.indexrelid)::float8
        FROM pg_index i WHERE i.indrelid = 'brand_foods'::regclass
        ORDER BY 1`;
        const [avg] = await prisma.$queryRaw<Record<string, number>[]>`
        SELECT round(avg(length("source_key")), 1)::float8 AS source_key, round(avg(length("barcode")), 1)::float8 AS barcode,
               round(avg(length("name")), 1)::float8 AS name, round(avg(length("brand")), 1)::float8 AS brand,
               round(avg(length("category")), 1)::float8 AS category,
               round(avg(length("serving_description")), 1)::float8 AS serving_description
        FROM "brand_foods"`;
        const [{ version }] = await prisma.$queryRaw<
          { version: string }[]
        >`SELECT version() AS version`;
        const total = sizes.reduce((s, x) => s + x.bytes, 0);
        const per10k = (b: number) => Math.round((b * 10_000) / CI_ROWS);
        const mb = (b: number) => (b / 1024 / 1024).toFixed(1);
        // eslint-disable-next-line no-console
        console.log(
          [
            `Z1 brand_foods with ${CI_ROWS} generated rows, after VACUUM ANALYZE (${version.split(' on ')[0]}):`,
            ...sizes.map(
              (x) =>
                `  ${x.name}: ${x.bytes} bytes = ${per10k(x.bytes)} bytes per 10,000 rows; at 1,000,000 rows about ${mb(per10k(x.bytes) * 100)} MB`,
            ),
            `  total: ${total} bytes = ${per10k(total)} bytes per 10,000 rows; at 1,000,000 rows about ${mb(per10k(total) * 100)} MB`,
            `  average text lengths: ${JSON.stringify(avg)}`,
          ].join('\n'),
        );
        expect(sizes.length).toBe(4);
        for (const x of sizes) expect([x.name, x.bytes > 0]).toEqual([x.name, true]);
      });

      it(
        'S3 the word search: median and slowest of 20 inside the bound, on the word index',
        async () => {
          const typed = 'greek yogurt';
          const found = await read().searchBrandFoods(prisma, typed);
          expect(found.length).toBeGreaterThan(0);
          expect(found.length).toBeLessThanOrEqual(25);
          for (const f of found)
            expect(`${f.name} ${f.brand ?? ''}`.toLowerCase()).toMatch(
              /greek[\s\S]*yogurt|yogurt[\s\S]*greek/,
            );
          const [{ matches }] = await prisma.$queryRaw<{ matches: number }[]>`
        SELECT count(*)::int AS matches FROM "brand_foods"
        WHERE to_tsvector('english'::regconfig, "name" || ' ' || coalesce("brand", '')) @@ to_tsquery('english', 'greek & yogurt:*')`;
          const t = await timeOf(() => read().searchBrandFoods(prisma, typed));
          const plan = await explain(read().brandWordSearchStatement(typed, 25));
          // eslint-disable-next-line no-console
          console.log(
            `S3 word search "${typed}" over ${CI_ROWS} rows (${matches} match): median ${t.median.toFixed(1)} ms, slowest ${t.max.toFixed(1)} ms of 20\n${plan}`,
          );
          expect(plan).toMatch(/brand_foods_words_idx/);
          expect(t.median).toBeLessThanOrEqual(BOUND.word.median);
          expect(t.max).toBeLessThanOrEqual(BOUND.word.max);
        },
        STEP_MS,
      );

      it(
        'S3 the barcode lookup: median and slowest of 20 inside the bound, on the barcode index',
        async () => {
          const row = rows.find((r) => r.barcode?.startsWith('00'))!;
          const code = row.barcode!.replace(/^0+/, '');
          expect((await read().findBrandFoodByBarcode(prisma, code))?.source_key).toBe(
            row.source_key,
          );
          const t = await timeOf(() => read().findBrandFoodByBarcode(prisma, code));
          const plan = await explain(read().brandBarcodeStatement(code));
          // eslint-disable-next-line no-console
          console.log(
            `S3 barcode lookup ${code} over ${CI_ROWS} rows: median ${t.median.toFixed(1)} ms, slowest ${t.max.toFixed(1)} ms of 20\n${plan}`,
          );
          expect(plan).toMatch(/brand_foods_barcode_idx/);
          expect(t.median).toBeLessThanOrEqual(BOUND.barcode.median);
          expect(t.max).toBeLessThanOrEqual(BOUND.barcode.max);
        },
        STEP_MS,
      );
    });
  },
);
