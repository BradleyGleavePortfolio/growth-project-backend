/**
 * Review seat LO on #1482, never merged: the two steps of recipes-load.yml, word for word, against the loader compiled as the
 * Dockerfile compiles it, in a process of its own, on a real database. A stand-in for flyctl runs what it is given.
 */
import { execFileSync, spawn, spawnSync } from 'child_process';
import { chmodSync, cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'fs';
import { load as parseYaml } from 'js-yaml';
import { tmpdir } from 'os';
import { join } from 'path';
import { PrismaClient } from '@prisma/client';
import * as ts from 'typescript';

const DB_URL = process.env.TEST_DATABASE_URL ?? '';
if (!DB_URL && process.env.CI === 'true') throw new Error('TEST_DATABASE_URL is missing');
const ROOT = join(__dirname, '..', '..');
const LOADER = 'dist/recipes-load/scripts/recipes/load.js';
const DATA = 'dist/recipes-load/prisma/data';
type File = { library_key: string; title: string }[];

(DB_URL ? describe : describe.skip)('LO 1482: the button, end to end', () => {
  const db = new PrismaClient({ datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=5') } } });
  const app = mkdtempSync(join(tmpdir(), 'lo1482-app-'));
  const work = mkdtempSync(join(tmpdir(), 'lo1482-work-'));
  const steps = (
    parseYaml(readFileSync(join(ROOT, '.github/workflows/recipes-load.yml'), 'utf8')) as {
      jobs: Record<string, { steps: { name?: string; run?: string }[] }>;
    }
  ).jobs['recipes-load'].steps;
  const url = (options = '') => {
    const u = new URL(DB_URL);
    u.search = '';
    return options ? `${u.toString()}?options=${encodeURIComponent(options)}` : u.toString();
  };

  beforeAll(() => {
    const out = join(app, 'dist/recipes-load');
    mkdirSync(join(app, 'dist'), { recursive: true });
    if (process.env.LO_TRANSPILE) {
      // This machine compiles nothing whole: the same files, one by one.
      const files = ['scripts/recipes/load', 'scripts/recipes/file', 'scripts/recipes/check', 'scripts/recipes/check-foods',
        'scripts/recipes/check-words', 'src/common/ingredient-line', 'src/recipes/allergens', 'src/observability/log-pii'];
      const seen = new Set<string>();
      const take = (f: string) => {
        if (seen.has(f)) return;
        seen.add(f);
        const text = readFileSync(join(ROOT, `${f}.ts`), 'utf8');
        const js = ts.transpileModule(text, { compilerOptions: { module: ts.ModuleKind.CommonJS, target: ts.ScriptTarget.ES2021, esModuleInterop: false } }).outputText;
        mkdirSync(join(out, f, '..'), { recursive: true });
        writeFileSync(join(out, `${f}.js`), js);
        for (const m of js.matchAll(/require\("(\.[^"]+)"\)/g)) take(join(f, '..', m[1]));
      };
      files.forEach(take);
      mkdirSync(join(app, DATA), { recursive: true });
      for (const n of ['library-recipes.json', 'library-recipes.foods.json', 'usda-foods.jsonl.gz', 'seed-foods.json'])
        cpSync(join(ROOT, 'prisma/data', n), join(app, DATA, n));
    } else {
      // The line of the Dockerfile, word for word.
      const line = /^RUN (npx tsc -p tsconfig\.recipes-load\.json(?:.*\\\n)*.*)$/m.exec(readFileSync(join(ROOT, 'Dockerfile'), 'utf8'));
      execFileSync('bash', ['-ec', (line?.[1] ?? 'exit 9').replace(/\\\n/g, ' ')], { cwd: ROOT, stdio: 'inherit' });
      cpSync(join(ROOT, 'dist/recipes-load'), out, { recursive: true });
    }
    symlinkSync(join(ROOT, 'node_modules'), join(app, 'node_modules'));
    writeFileSync(
      join(work, 'flyctl'),
      `#!/usr/bin/env bash\nset -o pipefail\ncmd="\${*: -1}"\necho "Connecting to fdaa:0:1::2..."\n[ -n "\${NO_ANSWER:-}" ] && { echo "$SERVER_URL" >&2; exit 1; }\n` +
        `env -i PATH="$PATH" HOME=/tmp NODE_ENV=production DATABASE_URL="postgresql://x:hunter2@127.0.0.1:1/none" DIRECT_URL="$SERVER_URL" \${cmd//\\/app\\//${app}/} | sed 's#${app}/#/app/#g'\n`,
    );
    chmodSync(join(work, 'flyctl'), 0o755);
  }, 300_000);
  afterAll(async () => {
    await db.$disconnect();
    rmSync(app, { recursive: true, force: true });
    rmSync(work, { recursive: true, force: true });
  });

  const env = (DO: string, server: string, more: object = {}) => ({
    ...{ PATH: `${work}:${process.env.PATH ?? ''}`, HOME: '/tmp', DO, APP: 'app', SERVER_URL: server },
    ...{ GITHUB_STEP_SUMMARY: join(work, 'summary') },
    ...more,
  });
  /** One step of the workflow in a checkout of main. */
  const step = (name: RegExp, DO: string, server = url(), more: object = {}) => {
    writeFileSync(join(work, 'summary'), '');
    const script = steps.find((s) => name.test(s.name ?? ''))?.run ?? 'exit 99';
    const r = spawnSync('bash', ['-e', '-c', script], { cwd: ROOT, encoding: 'utf8', env: env(DO, server, more) as NodeJS.ProcessEnv });
    const summary = readFileSync(join(work, 'summary'), 'utf8');
    const all = `${r.stdout}${r.stderr}${summary}`;
    expect(all).not.toMatch(/hunter2|postgres(ql)?:\/\/|127\.0\.0\.1|localhost|:\d{4,5}\//);
    return { code: r.status, lines: r.stdout.trimEnd().split('\n'), summary };
  };
  const check = (DO = 'look', more: object = {}) => step(/^Check that/, DO, url(), more);
  const press = (DO: string, server = url()) => step(/^Run the loader/, DO, server);
  /** Every row a load could touch or that points at one, with the write that made it. */
  const all = async () =>
    db.$queryRawUnsafe<{ t: string; row: string }[]>(
      ['Recipe', 'SavedRecipe', 'MealTemplate', 'DailyMealPlan', 'DailyMealPlanSlot', 'DailyMealPlanAssignment', 'User', 'UserProfile']
        .map((t) => `SELECT '${t}' AS t, x.xmin::text || x.ctid::text || to_jsonb(x)::text AS row FROM "${t}" x`)
        .join(' UNION ALL ') + ' ORDER BY 1, 2',
    );
  const next = async () =>
    (await db.$queryRaw<{ n: string }[]>`SELECT pg_snapshot_xmax(pg_current_snapshot())::text AS n`)[0].n;
  const held = () => db.recipe.count({ where: { library_key: { not: null } } });
  const put = (name: string, change: (b: Buffer) => Buffer | string) => {
    const at = join(app, name);
    const was = readFileSync(at);
    writeFileSync(at, change(was));
    return () => writeFileSync(at, was);
  };
  const file = JSON.parse(readFileSync(join(ROOT, 'prisma/data/library-recipes.json'), 'utf8')) as File;

  it('the compiled loader is there and the live server is told from main', () => {
    expect(existsSync(join(app, LOADER))).toBe(true);
    expect(check()).toMatchObject({ code: 0, lines: ['The live server has the loader and the recipes of main.'] });
    // Without an answer, or with another list, no loader is run.
    expect(check('load', { NO_ANSWER: '1' }).code).toBe(1);
    const back = put(`${DATA}/library-recipes.json`, (b) => b.subarray(0, 70_000));
    expect(check('load')).toMatchObject({ code: 1, summary: expect.stringContaining('another list of recipes than main') });
    back();
  });

  it('look writes nothing: green where nothing can be written, no write counted, every row the same', async () => {
    const coach = await db.user.create({ data: { email: 'lo1482@example.test', name: 'Coach', role: 'coach', supabase_id: 'lo1482' } });
    const dish = { prep_time_min: 1, cook_time_min: 1, servings: 1, calories: 1, protein: 1, carbs: 1, fat: 1, ingredients: ['x'], instructions: ['x'], tags: [] };
    await db.recipe.create({ data: { ...dish, title: file[0].title, created_by_id: coach.id } });
    const before = await all();
    const from = await next();
    const looked = press('look', url('-c default_transaction_read_only=on'));
    expect(looked.code).toBe(0);
    expect(looked.lines).toHaveLength(94);
    expect(looked.lines[93]).toBe('[recipes] look, nothing written: 92 recipes in the file, 92 new, 0 changed, 0 the same, 0 withdrawn, 0 withdrawn before');
    expect(press('look').lines).toEqual(looked.lines);
    expect(await next()).toBe(from);
    expect(await all()).toEqual(before);
    // The same session refuses a load: red, and nothing there.
    const loaded = press('load', url('-c default_transaction_read_only=on'));
    expect([loaded.code, await held()]).toEqual([1, 0]);
    console.log('read only load says', loaded.lines.slice(-2));
    expect(await all()).toEqual(before);
  });

  const running = (args: string[]) => {
    const p = spawn('node', [join(app, LOADER), '--server-database', ...args], { env: { PATH: process.env.PATH, HOME: '/tmp', DIRECT_URL: url() } as NodeJS.ProcessEnv });
    let said = '';
    p.stdout.on('data', (d) => (said += String(d)));
    const done = new Promise<number | null>((ok) => p.on('close', (code) => ok(code)));
    return { p, done, said: () => said };
  };
  const until = async (ok: () => Promise<boolean> | boolean) => {
    for (let i = 0; i < 300; i += 1) {
      if (await ok()) return;
      await new Promise((r) => setTimeout(r, 100));
    }
    throw new Error('never came');
  };
  const waiting = async () =>
    (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`)[0].n;

  it('killed while it writes its 92 rows: none is kept, no lock is left, the next press writes all', async () => {
    const before = await all();
    let free = () => {};
    const gate = new Promise<void>((ok) => (free = ok));
    const lock = db.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('LOCK TABLE "Recipe" IN SHARE MODE');
      await gate;
    }, { timeout: 60_000 });
    const run = running(['--confirm']);
    await until(async () => (await waiting()) > 0);
    // What it will do stands there before the first write.
    expect(run.said().split('\n').filter((l) => l.startsWith('[recipes] new: '))).toHaveLength(92);
    run.p.kill('SIGKILL');
    await run.done;
    free();
    await lock;
    await until(async () => (await db.$queryRaw<{ n: number }[]>`SELECT count(*)::int AS n FROM pg_locks WHERE locktype = 'advisory'`)[0].n === 0);
    expect(await all()).toEqual(before);
    const loaded = press('load');
    expect([loaded.code, await held()]).toEqual([0, 92]);
    expect(loaded.summary).toContain('### Recipes (load)');
  });

  it('a second press, and two at once, change no row', async () => {
    const before = await all();
    expect(press('load').lines).toEqual([
      expect.stringMatching(/^\[recipes\] database ".+", 92 recipes of the app in it$/),
      '[recipes] loaded: 92 recipes in the file, 0 new, 0 changed, 92 the same, 0 withdrawn, 0 withdrawn before',
    ]);
    const two = [running(['--confirm']), running(['--confirm'])];
    expect(await Promise.all(two.map((r) => r.done))).toEqual([0, 0]);
    expect(await all()).toEqual(before);
  });

  it('killed in the middle of many corrections: none of them is kept', async () => {
    await db.$executeRaw`UPDATE "Recipe" SET calories = 1 WHERE library_key IS NOT NULL`;
    const before = await all();
    // The fortieth correction waits for a lock; the 39 before it are written and not yet kept.
    const at = [...file].map((r) => r.library_key)[39];
    let free = () => {};
    const gate = new Promise<void>((ok) => (free = ok));
    const lock = db.$transaction(async (tx) => {
      await tx.$executeRaw`SELECT 1 FROM "Recipe" WHERE library_key = ${at} FOR UPDATE`;
      await gate;
    }, { timeout: 60_000 });
    const run = running(['--confirm']);
    await until(async () => (await waiting()) > 0);
    run.p.kill('SIGKILL');
    await run.done;
    free();
    await lock;
    const calories = async () => db.recipe.count({ where: { library_key: { not: null }, calories: 1 } });
    expect(await calories()).toBe(92);
    expect((await all()).filter((r) => r.t !== 'Recipe')).toEqual(before.filter((r) => r.t !== 'Recipe'));
    expect(press('load').lines.slice(-1)[0]).toContain('0 new, 92 changed, 0 the same');
    expect(await calories()).toBe(0);
  });

  it.each([
    ['library-recipes.json', 1],
    ['library-recipes.foods.json', 2],
    ['usda-foods.jsonl.gz', 2],
    ['seed-foods.json', 2],
  ])('a half %s in the server: red, named, nothing written', async (name) => {
    const before = await all();
    const back = put(`${DATA}/${name}`, (b) => b.subarray(0, Math.floor(b.length / 2)));
    const r = press('load');
    back();
    console.log(name, r.lines);
    expect(r.code).toBe(1);
    expect(r.lines.join('\n')).toContain(`stopped, nothing written: the file ${name} is cut off or damaged`);
    expect(await all()).toEqual(before);
  });

  it('a half loader, a database that is not there, and one that is not ours: red, nothing written, no address', async () => {
    const back = put(LOADER, (b) => b.subarray(0, 4000));
    const half = press('load');
    back();
    expect([half.code, half.lines[0]]).toEqual([1, 'The loader said nothing.']);
    const other = new URL(url());
    other.pathname = '/template1';
    const wrong = press('load', other.toString());
    expect([wrong.code, wrong.lines[0]]).toEqual([1, expect.stringContaining('the migration 20270502014000_recipe_library is missing')]);
    const gone = press('load', 'postgresql://app:hunter2@127.0.0.1:1/none');
    console.log('gone', gone.lines, 'wrong', wrong.lines);
    expect(gone.code).toBe(1);
  });

  it('taken out, then with a new key and a new title at once: what a bookmark holds', async () => {
    const [one] = file;
    const row = await db.recipe.findUniqueOrThrow({ where: { library_key: one.library_key } });
    const coach = await db.user.findFirstOrThrow({ where: { email: 'lo1482@example.test' } });
    await db.savedRecipe.create({ data: { user_id: coach.id, recipe_id: row.id } });
    type Table = { recipes: Record<string, unknown> };
    const files = (list: (f: File) => File, table: (t: Table) => void) => {
      const a = put(`${DATA}/library-recipes.json`, (b) => JSON.stringify(list(JSON.parse(b.toString()) as File)));
      const c = put(`${DATA}/library-recipes.foods.json`, (b) => {
        const t = JSON.parse(b.toString()) as Table;
        table(t);
        return JSON.stringify(t);
      });
      return () => [a, c].forEach((back) => back());
    };
    const out = files((f) => f.slice(1), (t) => void delete t.recipes[one.library_key]);
    expect(check('load').code).toBe(1); // another list than main
    expect(press('load').lines).toEqual([
      expect.stringContaining('92 recipes'),
      `[recipes] withdrawn: ${one.library_key}, ${one.title}`,
      expect.stringContaining('91 recipes in the file, 0 new, 0 changed, 91 the same, 1 withdrawn, 0 withdrawn before'),
    ]);
    expect(await db.recipe.findUniqueOrThrow({ where: { id: row.id } })).toMatchObject({ is_public: false, allergens: row.allergens });
    expect(press('load').lines.slice(-1)[0]).toContain('0 withdrawn, 1 withdrawn before');
    out();
    const moved = files(
      (f) => [{ ...f[0], library_key: 'tgp/lo-new-key' }, ...f.slice(1)],
      (t) => {
        t.recipes['tgp/lo-new-key'] = t.recipes[one.library_key];
        delete t.recipes[one.library_key];
      },
    );
    expect(press('load').lines[1]).toBe(`[recipes] changed: tgp/lo-new-key, ${one.title}, before ${one.library_key} (library_key, is_public)`);
    const now = await db.recipe.findMany({ where: { title: one.title, library_key: { not: null } } });
    expect(now.map((r) => [r.id, r.library_key, r.is_public])).toEqual([[row.id, 'tgp/lo-new-key', true]]);
    moved();
    expect(press('load').code).toBe(0);
    expect(await held()).toBe(92);
    expect(await db.savedRecipe.count({ where: { recipe_id: row.id } })).toBe(1);
    // Key and title new at once: another recipe. The old one is withdrawn with its bookmark, the new one starts.
    const both = files(
      (f) => [{ ...f[0], library_key: 'tgp/lo-other', title: 'Another Name' }, ...f.slice(1)],
      (t) => {
        t.recipes['tgp/lo-other'] = t.recipes[one.library_key];
        delete t.recipes[one.library_key];
      },
    );
    expect(press('load').lines.slice(1)).toEqual([
      '[recipes] new: tgp/lo-other, Another Name',
      `[recipes] withdrawn: ${one.library_key}, ${one.title}`,
      expect.stringContaining('1 new, 0 changed, 91 the same, 1 withdrawn, 0 withdrawn before'),
    ]);
    both();
    expect((await db.savedRecipe.findFirstOrThrow({ where: { user_id: coach.id }, include: { recipe: true } })).recipe).toMatchObject({ id: row.id, is_public: false });
  });
});
