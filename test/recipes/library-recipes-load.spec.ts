/**
 * RECIPES-LOAD-BE: what the loader of the app's recipes (scripts/recipes/load.ts) refuses, and what it says. The rows
 * themselves are tested on a real database in test/rls/recipes-load-rls.spec.ts.
 */
import type { PrismaClient } from '@prisma/client';
import { readLibrary } from '../../scripts/recipes/file';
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
      return [{ n: rules }];
    },
    $executeRaw: async () => void calls.push('lock'),
    recipe: {
      findMany: async ({ where }: { where: object }) => {
        expect(where).toEqual({ library_key: { not: null } });
        return answers.length > 1 ? answers.shift() : answers[0];
      },
      createMany: async ({ data }: { data: object[] }) => void calls.push(`create ${data.length}`),
      update: async ({ where }: { where: { library_key: string } }) =>
        void calls.push(`update ${where.library_key}`),
    },
  };
  const db = {
    ...tx,
    $transaction: async (work: (t: typeof tx) => Promise<unknown>) => work(tx),
    $disconnect: async () => void calls.push('bye'),
  };
  return { calls, connect: () => cast<PrismaClient>(db) };
}

async function run(args: string[], db = database(), read = () => all) {
  const said: string[] = [];
  let connections = 0;
  const connect = () => {
    connections += 1;
    return db.connect();
  };
  const code = await main(args, { log: (line) => void said.push(line), read, connect });
  expect(said.join('\n')).not.toContain(SECRET);
  return { code, said, connections, calls: db.calls };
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
  ])('%s: explains itself, connects to nothing and repeats nothing typed', async (_what, args) => {
    const { code, said, connections } = await run(args);
    expect([code, connections, said.length]).toEqual([2, 0, 1]);
    expect(said[0]).toMatch(
      /^\[recipes\] usage: (missing --database-url <url>|only --database-url)/,
    );
  });

  it('an address in the environment is never used', async () => {
    const before = process.env.DATABASE_URL;
    process.env.DATABASE_URL = URL;
    try {
      expect(await run(['--confirm'])).toMatchObject({ code: 2, connections: 0 });
    } finally {
      if (before === undefined) delete process.env.DATABASE_URL;
      else process.env.DATABASE_URL = before;
    }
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

  it('without --confirm it counts, one line, and writes nothing', async () => {
    const reads = [[...stored.slice(2), { ...stored[1], title: 'Old' }, { library_key: 'tgp/x' }]];
    const { code, said, calls } = await run(RIGHT, database({ reads }));
    expect([code, calls]).toEqual([0, ['bye']]);
    expect(said).toEqual([
      '[recipes] dry run, nothing written: 92 recipes in the file, 1 new, 1 changed, 90 the same, ' +
        '1 in the table and no longer in the file',
    ]);
  });

  it('what cannot be read back after the write is not kept', async () => {
    const { code, said, calls } = await run([...RIGHT, '--confirm'], database({ reads: [[]] }));
    expect([code, calls]).toEqual([1, ['lock', 'create 92', 'bye']]);
    expect(said[0]).toContain('the table does not hold what was written, so nothing was kept');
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
      is_public: false,
    });
    for (const column of ['created_by_id', 'image_url', 'id'])
      expect(wrap).not.toHaveProperty(column);
  });
});
