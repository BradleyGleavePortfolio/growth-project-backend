/**
 * LIST-LOAD-BE: what the button does inside the live server (scripts/brand-foods/button.ts), on a test database: a look
 * writes nothing, a load puts every food in and a second one changes nothing, a broken file is refused whole, taking back
 * empties the table, and a load that falls asleep holds no other run for long. LIST-LOAD-GENTLE-BE: a load that is called
 * off or finds the database slow stops, what is in stays in, and the next one goes on there. Gate: TEST_DATABASE_URL
 * (CI=true without it fails).
 */
import { PrismaClient } from '@prisma/client';
import { rmSync } from 'fs';
import { main, PACE } from '../../scripts/brand-foods/button';
import {
  fixtureLines,
  fixtureRows,
  generatedRows,
  writeGz,
} from '../fixtures/brand-table-be/brand-list';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true')
  throw new Error('food-list-button-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');

(DB_URL ? describe : describe.skip)('LIST-LOAD-BE: the button on a test database', () => {
  const prisma = new PrismaClient({ datasources: { db: { url: DB_URL } } });
  const foods = fixtureRows().length;
  const file = writeGz('button.jsonl.gz', fixtureLines().join('\n') + '\n');
  const runWith = async (over: Parameters<typeof main>[1], ...args: string[]) => {
    const said: string[] = [];
    const code = await main(args, {
      log: (line) => void said.push(line),
      env: { DIRECT_URL: DB_URL, DATABASE_URL: 'postgresql://not-this-one/x' },
      ...over,
    });
    return { code, said };
  };
  const run = (...args: string[]) => runWith({}, ...args);
  const rows = () =>
    prisma.$queryRaw<{ row: string; xmin: string }[]>`
      SELECT b::text AS row, b.xmin::text AS xmin FROM "brand_foods" b ORDER BY b."source_key"`;
  const count = async () => (await rows()).length;

  beforeAll(() => prisma.$executeRaw`TRUNCATE "brand_foods"`);
  afterAll(async () => {
    await prisma.$executeRaw`TRUNCATE "brand_foods"`;
    await prisma.$disconnect();
  });

  it('a look says what the file holds, what a load would add and that it fits, and writes nothing', async () => {
    const { code, said } = await run('look', file);
    expect(code).toBe(0);
    expect(said[0]).toMatch(
      new RegExp(
        `^\\[food list\\] the file: ${foods} foods, all checked \\(USDA \\d+, Open Food Facts \\d+\\)$`,
      ),
    );
    expect(said[1]).toMatch(
      /^\[food list\] the database "[^"]+": 0 foods of the list in it \(0 MB\)$/,
    );
    expect(said[2]).toBe(`[food list] ${foods} foods are new, 0 are there already`);
    expect(said[3]).toMatch(
      /^\[food list\] it fits the 8 GB of the Pro plan: the database has \d+ MB now and /,
    );
    expect(said.slice(4)).toEqual(['[food list] looked, nothing written']);
    expect(await count()).toBe(0);
  });

  it('a load puts every food in; a second one changes none; a look then finds them all', async () => {
    const first = await run('load', file);
    expect(first.code).toBe(0);
    expect(first.said[first.said.length - 1]).toContain(
      `loaded: ${foods} new, 0 changed, 0 the same; ${foods} foods of the list are in the database now`,
    );
    const held = await rows();
    expect(held).toHaveLength(foods);
    const second = await run('load', file);
    expect(second.said[second.said.length - 1]).toContain(
      `loaded: 0 new, 0 changed, ${foods} the same;`,
    );
    expect(await rows()).toEqual(held);
    expect((await run('look', file)).said[2]).toBe(
      `[food list] 0 foods are new, ${foods} are there already`,
    );
  });

  it('a file with one bad row at its very end is refused, and nothing of it is written', async () => {
    const held = await rows();
    const good = generatedRows(1201).map((r) => JSON.stringify(r));
    const bad = JSON.stringify({
      ...generatedRows(1)[0],
      source_key: 'usda-branded:9',
      calories: 2000,
    });
    const broken = writeGz(
      'button-bad.jsonl.gz',
      ['{"about":"test"}', ...good, bad].join('\n') + '\n',
    );
    const { code, said } = await run('load', broken);
    expect(code).toBe(1);
    expect(said).toEqual([
      expect.stringMatching(
        /^\[food list\] stopped, nothing written: line 1203: calories is not a number from 0 to \d+$/,
      ),
    ]);
    expect(await rows()).toEqual(held);
  });

  it('taking back empties the table, and a second time finds nothing', async () => {
    expect(await count()).toBe(foods);
    expect(await run('take-back')).toEqual({
      code: 0,
      said: [`[food list] taken back: ${foods} foods are out, 0 are left`],
    });
    expect(await count()).toBe(0);
    expect((await run('take-back')).said).toEqual([
      '[food list] taken back: 0 foods are out, 0 are left',
    ]);
  });

  describe('LIST-LOAD-GENTLE-BE: a load that stops in the middle', () => {
    const many = generatedRows(1201);
    const list = () =>
      writeGz(
        'button-parts.jsonl.gz',
        ['{"about":"test"}', ...many.map((r) => JSON.stringify(r))].join('\n') + '\n',
      );
    const quick = { ...PACE, rest: 0, wait: 1 };
    /** The load's own client; `then` runs after each look-up of a food just written. */
    const watched = (then: (looks: number) => Promise<void> | void) => {
      let looks = 0;
      return (url: string) =>
        new PrismaClient({ datasourceUrl: url, log: [] }).$extends({
          query: {
            async $queryRaw({ args, query }) {
              const out: unknown = await query(args);
              if (args.sql.startsWith('SELECT 1 FROM "brand_foods"')) await then((looks += 1));
              return out;
            },
          },
        }) as unknown as PrismaClient;
    };
    beforeEach(() => prisma.$executeRaw`TRUNCATE "brand_foods"`);

    it('its run ended on GitHub, so its file is gone: 500 foods stay in, and the next load goes on there', async () => {
      const big = list();
      const connect = watched(() => rmSync(big, { force: true }));
      const off = await runWith({ connect, pace: quick }, 'load', big);
      expect([off.code, off.said[off.said.length - 1]]).toEqual([
        1,
        '[food list] stopped, 500 of 1,201 foods are in and stay in, and the same load goes on there: this run was called off',
      ]);
      const held = await rows();
      expect(held).toHaveLength(500);
      const next = await runWith({ pace: quick }, 'load', list());
      expect([next.code, next.said[next.said.length - 1]]).toEqual([
        0,
        expect.stringContaining(
          'loaded: 701 new, 0 changed, 500 the same; 1,201 foods of the list',
        ),
      ]);
      const keys = new Set(held.map((r) => r.row));
      expect((await rows()).filter((r) => keys.has(r.row))).toEqual(held);
    });

    it('a take-back between a look-up and the next part ends the load, and no food is left', async () => {
      const connect = watched(async (looks) => {
        if (looks === 1) await run('take-back');
      });
      const ended = await runWith({ connect, pace: quick }, 'load', list());
      expect([ended.code, await count()]).toEqual([1, 0]);
      expect(ended.said[ended.said.length - 1]).toContain(
        'the list was taken out while it was loaded',
      );
    });

    it('the database is slow: it waits, and stops after five waits; a slow moment alone does not stop it', async () => {
      const asleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
      let looks = 0;
      const always = watched(async (n) => ((looks = n), asleep(60)));
      const stopped = await runWith(
        { connect: always, pace: { ...quick, read: 50 } },
        'load',
        list(),
      );
      expect([stopped.code, looks, await count()]).toEqual([1, 6, 500]);
      // One line for each wait, so that the log never stands still without a reason.
      expect(stopped.said.filter((l) => l.includes('the load waits (')).length).toBe(5);
      expect(stopped.said[stopped.said.length - 1]).toContain(
        '500 of 1,201 foods are in and stay in, and the same load goes on there: the database is slow to answer now',
      );
      const once = watched((n) => (n === 1 ? asleep(1_100) : undefined));
      const went = await runWith(
        { connect: once, pace: { ...quick, read: 1_000 } },
        'load',
        list(),
      );
      expect([went.code, await count()]).toEqual([0, 1201]);
    });
  });

  describe('while a first load is asleep in the middle', () => {
    const many = generatedRows(1201);
    const big = writeGz(
      'button-big.jsonl.gz',
      ['{"about":"test"}', ...many.map((r) => JSON.stringify(r))].join('\n') + '\n',
    );
    /** Starts a load that stands still after its first 500 foods, as on a machine that was put to sleep. */
    const fallAsleep = async (asleep: number) => {
      let wake = () => {};
      const woken = new Promise<void>((done) => (wake = done));
      let end: ReturnType<typeof run> | undefined;
      await new Promise<void>((stands) => {
        const connect = (url: string) =>
          new PrismaClient({ datasourceUrl: url, log: [] }).$extends({
            query: {
              async $queryRaw({ args, query }) {
                const out: unknown = await query(args);
                if (args.sql.includes('INSERT INTO "brand_foods"')) {
                  stands();
                  await woken;
                }
                return out;
              },
            },
          }) as unknown as PrismaClient;
        end = runWith({ connect, waits: { asleep, lock: 1_000 } }, 'load', big);
      });
      return { wake, end };
    };
    /** What a run says, or that it stood still for ten seconds. */
    const soon = (result: ReturnType<typeof run>) => {
      let timer: NodeJS.Timeout | undefined;
      const still = new Promise<{ code: number; said: string[] }>((done) => {
        timer = setTimeout(() => done({ code: -1, said: ['it stands still'] }), 10_000);
      });
      return Promise.race([result, still]).finally(() => clearTimeout(timer));
    };

    beforeEach(() => prisma.$executeRaw`TRUNCATE "brand_foods"`);

    it.each<[string, string[], string, number]>([
      ['load', [file], `loaded: ${foods} new, 0 changed, 0 the same;`, foods],
      ['take-back', [], 'taken back: 0 foods are out, 0 are left', 0],
    ])(
      'the database ends it, nothing of it is written, and a %s goes through',
      async (what, args, last, left) => {
        const first = await fallAsleep(1_000);
        const second = runWith({ waits: { asleep: 1_000, lock: 8_000 } }, what, ...args);
        const { code, said } = await soon(second);
        first.wake();
        const ended = await first.end;
        await second;
        expect([code, said[said.length - 1]]).toEqual([0, expect.stringContaining(last)]);
        expect(ended?.code).toBe(1);
        expect(ended?.said.join()).toContain('the database did not answer as it should');
        expect(await count()).toBe(left);
      },
      30_000,
    );

    it.each([
      ['load', [file]],
      ['take-back', []],
    ])(
      'a %s that waits too long says that another run holds the list, and changes nothing',
      async (what: string, args: string[]) => {
        const first = await fallAsleep(60_000);
        const second = runWith({ waits: { asleep: 1_000, lock: 1_000 } }, what, ...args);
        const { code, said } = await soon(second);
        first.wake();
        const ended = await first.end;
        await second;
        expect([code, said[said.length - 1]]).toEqual([
          1,
          '[food list] stopped, nothing written: another run holds the list. Wait five minutes and look again',
        ]);
        expect(ended?.code).toBe(0);
        expect(await count()).toBe(many.length);
      },
      30_000,
    );
  });
});
