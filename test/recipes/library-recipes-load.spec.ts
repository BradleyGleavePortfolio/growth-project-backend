/**
 * RECIPES-LOAD-BE: what the loader of the app's recipes (scripts/recipes/load.ts) refuses, and what it says. The rows
 * themselves are tested on a real database in test/rls/recipes-load-rls.spec.ts.
 */
import type { PrismaClient } from '@prisma/client';
import { gunzipSync } from 'zlib';
import { readData, readLibrary } from '../../scripts/recipes/file';
import { main, rowOf } from '../../scripts/recipes/load';
import { cast } from '../engagement/_fake-db';

const SECRET = 'made-up-password';
const URL = `postgresql://loader:${SECRET}@db.example.test:5432/app`;
const all = readLibrary();

/** A stand-in for the database: how many of the two rules it has, and what a read of the table answers. */
function database({ rules = 2, reads = [[]] as object[][], fails = undefined as unknown } = {}) {
  const calls: string[] = [];
  const answers = [...reads];
  const tx = {
    $queryRaw: async () => {
      if (fails) throw fails;
      return [{ name: 'lane', held: rules }];
    },
    $executeRaw: async () => void calls.push('lock'),
    recipe: {
      findMany: async ({ where }: { where: object }) => {
        expect(where).toEqual({ library_key: { not: null } });
        return answers.length > 1 ? answers.shift() : answers[0];
      },
      createMany: async ({ data }: { data: object[] }) => void calls.push(`create ${data.length}`),
      update: async (args: { where: { library_key: string }; data: { is_public: boolean } }) =>
        void calls.push(`${args.data.is_public ? 'update' : 'withdraw'} ${args.where.library_key}`),
    },
  };
  const db = {
    ...tx,
    $transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx),
    $disconnect: async () => void calls.push('bye'),
  };
  return { calls, connect: () => cast<PrismaClient>(db) };
}

async function run(args: string[], db = database(), read = () => all, env = {}) {
  const said: string[] = [];
  let connections = 0;
  const used: string[] = [];
  const connect = (url: string) => {
    connections += 1;
    used.push(url);
    return db.connect();
  };
  const code = await main(args, { log: (line) => void said.push(line), read, connect, env });
  expect(said.join('\n')).not.toContain(SECRET);
  return { code, said, connections, used, calls: db.calls };
}
const RIGHT = ['--database-url', URL];
const stored = all.map(rowOf);

describe('RECIPES-LOAD-BE: the loader', () => {
  it.each([
    ['nothing', []],
    ['no address', ['--confirm']],
    ['no address after its flag', ['--database-url']],
    ['a flag in place of the address', ['--database-url', '--confirm']],
    ['another kind of address', ['--database-url', `https://loader:${SECRET}@example.test`]],
    ['a flag nobody knows', [...RIGHT, '--force']],
    ['the address without its flag', [URL, '--confirm']],
    ['the address joined to its flag', [`--database-url=${URL}`]],
    ['two databases', [...RIGHT, '--server-database']],
    ['a server without a database', ['--server-database', '--confirm']],
  ])('%s: explains itself, connects to nothing and repeats nothing typed', async (_what, args) => {
    const { code, said, connections } = await run(args);
    expect([code, connections, said.length]).toEqual([2, 0, 1]);
    expect(said[0]).toMatch(
      /^\[recipes\] usage: (missing --database-url <url>|only --database-url|--database-url <url> or|DIRECT_URL and DATABASE_URL are not set here)/,
    );
  });

  it('an address in the environment is used only with --server-database, the direct one first', async () => {
    const both = { DATABASE_URL: `${URL}?pooled`, DIRECT_URL: URL };
    expect(await run(['--confirm'], database(), undefined, both)).toMatchObject({
      code: 2,
      connections: 0,
    });
    expect(await run([...RIGHT, '--server-database'], database(), undefined, both)).toMatchObject({
      code: 2,
      connections: 0,
    });
    const server = async (env: object) =>
      (await run(['--server-database'], database({ reads: [stored] }), undefined, env)).used;
    expect(await server(both)).toEqual([URL]);
    expect(await server({ DATABASE_URL: URL })).toEqual([URL]);
  });

  it.each<[string, () => typeof all, string]>([
    [
      'cut off in the middle',
      () => readData('library-recipes.json', (f) => JSON.parse(f.subarray(0, 90_000).toString())),
      'the file library-recipes.json is cut off or damaged',
    ],
    [
      'a packed one, cut off',
      () =>
        readData('usda-foods.jsonl.gz', (f) => {
          gunzipSync(f.subarray(0, 90_000));
          return all;
        }),
      'the file usda-foods.jsonl.gz is cut off or damaged',
    ],
    ['not there', () => readData('gone.json', () => all), 'the file gone.json is missing'],
    [
      'of another shape',
      () => cast<typeof all>([{ ...all[0], ingredients: [7] }]),
      `${all[0].library_key}: ingredients`,
    ],
  ])(
    'a data file that is %s is named, and the database is not blamed',
    async (_what, read, why) => {
      const { code, said, connections } = await run([...RIGHT, '--confirm'], database(), read);
      expect([code, connections]).toEqual([1, 0]);
      expect(said.join('\n')).toContain(why);
      expect(said[said.length - 1]).toMatch(/^\[recipes\] stopped, nothing written: /);
      expect(said.join('\n')).not.toMatch(/database did not answer|running it again/);
    },
  );

  it('a check that breaks off is no fault of the database either', async () => {
    const broken = () => {
      throw new TypeError('made up');
    };
    expect(await run([...RIGHT, '--confirm'], database(), broken)).toMatchObject({
      code: 1,
      connections: 0,
      said: [
        '[recipes] stopped, nothing written: the recipes could not be checked (error=TypeError)',
      ],
    });
  });

  it('a file that is not right is refused before a connection is made', async () => {
    const wrong = () => all.map((r, i) => (i === 3 ? { ...r, contains: [] } : r));
    const { code, said, connections } = await run([...RIGHT, '--confirm'], database(), wrong);
    expect([code, connections]).toEqual([1, 0]);
    expect(said[0]).toContain(`${all[3].library_key}: check 1, contains nothing or`);
    expect(said[said.length - 1]).toBe('[recipes] stopped, nothing written: the file is not right');
  });

  it.each([[[]], [['--confirm']]])(
    'a database without the migration is refused %j',
    async (more) => {
      for (const rules of [0, 1]) {
        const { code, said, calls } = await run([...RIGHT, ...more], database({ rules }));
        expect(code).toBe(1);
        expect(said).toEqual([
          '[recipes] stopped, nothing written: the migration 20270502014000_recipe_library is missing in this database',
        ]);
        expect(calls.filter((c) => /create|update/.test(c))).toEqual([]);
      }
    },
  );

  const [first, second, third] = stored;
  const renamed = { ...third, library_key: 'tgp/an-old-key', title: third.title.toUpperCase() };
  const left = { ...first, library_key: 'tgp/left', title: 'Left the file' };
  const out = { ...left, library_key: 'tgp/out-before', is_public: false };
  /** One new, one that differs, one with another key, one that left the file, one that left it before. */
  const mixed = [
    ...stored.slice(3),
    { ...second, title: 'Old', calories: 1 },
    ...[renamed, left, out],
  ];
  const named = [
    '[recipes] database "lane", 117 recipes of the app in it',
    `[recipes] new: ${first.library_key}, ${first.title}`,
    `[recipes] changed: ${second.library_key}, ${second.title} (title, calories)`,
    `[recipes] changed: ${third.library_key}, ${third.title}, before tgp/an-old-key (library_key, title)`,
    '[recipes] withdrawn: tgp/left, Left the file',
  ];
  const counts =
    '116 recipes in the file, 1 new, 2 changed, 113 the same, 1 withdrawn, 1 withdrawn before';

  it('without --confirm it names the database and every recipe a load would touch, and writes nothing', async () => {
    const { code, said, calls } = await run(RIGHT, database({ reads: [mixed] }));
    expect([code, calls]).toEqual([0, ['bye']]);
    expect(said).toEqual([...named, `[recipes] look, nothing written: ${counts}`]);
  });

  it('with --confirm it says the same before it writes, and withdraws in place of deleting', async () => {
    const db = database({ reads: [mixed, [...stored, { ...left, is_public: false }, out]] });
    const told: number[] = [];
    const said: string[] = [];
    const log = (line: string) => {
      said.push(line);
      told.push(db.calls.length);
    };
    expect(await main([...RIGHT, '--confirm'], { log, connect: db.connect })).toBe(0);
    expect(said).toEqual([...named, `[recipes] loaded: ${counts}`]);
    // All names stand there before the first write; only the lock came earlier.
    expect(told).toEqual([1, 1, 1, 1, 1, 5]);
    expect(db.calls).toEqual([
      ...['lock', 'create 1', `update ${second.library_key}`, 'update tgp/an-old-key'],
      ...['withdraw tgp/left', 'bye'],
    ]);
  });

  it('what cannot be read back after the write is not kept', async () => {
    const offered = [...stored, left];
    for (const reads of [[[]], [offered]]) {
      const { code, said, calls } = await run([...RIGHT, '--confirm'], database({ reads }));
      expect([code, calls[0], calls[calls.length - 1]]).toEqual([1, 'lock', 'bye']);
      expect(said[said.length - 1]).toContain(
        'the table does not hold what was written, so nothing was kept',
      );
    }
  });

  it('an error of the database: only its kind and code are said', async () => {
    const fails = Object.assign(new Error(`cannot reach ${URL}`), { code: 'P1001' });
    const { code, said } = await run(RIGHT, database({ fails }));
    expect([code, said.length]).toEqual([1, 1]);
    expect(said[0]).toMatch(
      /^\[recipes\] stopped, the database did not answer as it should \(error=/,
    );
    expect(said[0]).not.toContain('example.test');
  });

  it('a row holds what the app hides a recipe by, and no person and no picture', () => {
    const wrap = rowOf(all.find((r) => r.library_key === 'tgp/salmon-wrap') ?? all[0]);
    expect(wrap).toMatchObject({
      allergens: ['dairy', 'eggs', 'fish', 'soy', 'sesame', 'gluten'],
      allergens_may_contain: ['dairy', 'soy', 'sesame'],
      allergens_declared: true,
      is_public: true,
    });
    for (const column of ['created_by_id', 'image_url', 'id'])
      expect(wrap).not.toHaveProperty(column);
  });
});
