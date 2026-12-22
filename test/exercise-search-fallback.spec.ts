/**
 * SEED-FALLBACK-BE - GET /exercises/search answers from the built-in list when
 * the outside service (ExerciseDB) fails or finds nothing.
 *
 * Runs over real HTTP with the production exception filter, so "status 200" is
 * what a phone would read. The outside service is always a stub on global.fetch:
 * nothing here ever leaves the machine.
 *
 * Cases marked "as today" are controls: they hold before and after the change.
 */
import 'reflect-metadata';
import * as http from 'node:http';
import type { AddressInfo } from 'node:net';
import { type INestApplication, Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { ExerciseLibraryController } from '../src/exercise-library/exercise-library.controller';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import type { Exercise, ExerciseSearchResult } from '../src/exercise-library/exercise.entity';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';

const KEY = 'outside-key-for-tests';
const QUOTA_BODY = `monthly quota used by ${KEY}`;

type Upstream = () => Promise<Response>;

const answers =
  (body: unknown, status = 200): Upstream =>
  async () =>
    new Response(typeof body === 'string' ? body : JSON.stringify(body), { status });

const rejects =
  (name: string, message: string): Upstream =>
  async () => {
    throw Object.assign(new Error(message), { name });
  };

const QUOTA_USED = answers(QUOTA_BODY, 429);

function outsideRow(n: number, over: Partial<Exercise> = {}): Exercise {
  return {
    id: String(n).padStart(4, '0'),
    name: `outside move ${n}`,
    bodyPart: 'chest',
    equipment: 'barbell',
    target: 'pectorals',
    secondaryMuscles: ['triceps'],
    instructions: ['Press up'],
    gifUrl: `https://cdn.example.test/${n}.gif`,
    ...over,
  };
}
const outsideRows = (count: number) => Array.from({ length: count }, (_, i) => outsideRow(i + 1));

let app: INestApplication | undefined;
let fetchStub: jest.SpyInstance;
let upstream: Upstream;

async function start(key: string | undefined = KEY): Promise<void> {
  const moduleRef = await Test.createTestingModule({
    controllers: [ExerciseLibraryController],
    providers: [
      ExerciseLibraryService,
      {
        provide: ConfigService,
        useValue: { get: (name: string) => (name === 'EXERCISEDB_API_KEY' ? key : undefined) },
      },
    ],
  }).compile();
  app = moduleRef.createNestApplication();
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
}

function get(path: string): Promise<{ status: number; text: string }> {
  const { port } = app!.getHttpServer().address() as AddressInfo;
  return new Promise((resolve, reject) => {
    http
      .get({ host: '127.0.0.1', port, path }, (res) => {
        let text = '';
        res.on('data', (chunk) => (text += chunk));
        res.on('end', () => resolve({ status: res.statusCode ?? 0, text }));
      })
      .on('error', reject);
  });
}

async function search(params: Record<string, string | number>): Promise<ExerciseSearchResult> {
  const query = new URLSearchParams(Object.entries(params).map(([k, v]) => [k, String(v)]));
  const { status, text } = await get(`/exercises/search?${query}`);
  expect({ status, text: status === 200 ? '' : text }).toEqual({ status: 200, text: '' });
  return JSON.parse(text) as ExerciseSearchResult;
}

/** Every page from the first (or a given cursor) to the end; fails if it never ends. */
async function walk(params: Record<string, string | number>, from?: string): Promise<string[]> {
  const ids: string[] = [];
  let cursor = from;
  for (let page = 0; page < 20; page++) {
    const result = await search(cursor ? { ...params, cursor } : params);
    ids.push(...result.items.map((e) => e.id));
    if (!result.nextCursor) return ids;
    cursor = result.nextCursor;
  }
  throw new Error('the list never ends');
}

const ids = (result: ExerciseSearchResult) => result.items.map((e) => e.id);
const ALL_BUILT_IN = SEED_EXERCISES.map((e) => e.id);
const LIST_AT_LOAD = JSON.stringify(SEED_EXERCISES);
const oldCursor = (offset: number) => Buffer.from(String(offset)).toString('base64url');

beforeEach(() => {
  upstream = answers([]);
  fetchStub = jest.spyOn(global, 'fetch').mockImplementation(() => upstream());
  for (const level of ['log', 'warn', 'error'] as const) {
    jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
  }
});

afterEach(async () => {
  await app?.close();
  app = undefined;
  jest.restoreAllMocks();
});

describe('the outside service fails', () => {
  const FAILURES: Array<[string, Upstream, string | undefined]> = [
    ['no key', answers([]), undefined],
    ['a timeout', rejects('AbortError', 'This operation was aborted'), KEY],
    ['401', answers('Invalid key', 401), KEY],
    ['402', answers('Payment required', 402), KEY],
    ['403', answers('Not subscribed', 403), KEY],
    ['429', QUOTA_USED, KEY],
    ['500', answers('Internal error', 500), KEY],
    ['503', answers('Unavailable', 503), KEY],
    ['a network error', rejects('TypeError', 'fetch failed'), KEY],
    ['a body that is not a list', answers({ message: 'Endpoint moved' }), KEY],
    ['an empty body', answers('null'), KEY],
  ];

  it.each(FAILURES)('%s: the same request answers 200 with built-in rows', async (_n, up, key) => {
    upstream = up;
    await start(key ?? '');
    const result = await search({ q: 'squat', limit: 2 });
    expect(Object.keys(result).sort()).toEqual(['items', 'nextCursor', 'total']);
    expect(ids(result)).toEqual(['seed:legs-001', 'seed:legs-002']);
    expect(result.total).toBe(3);
    const rest = await search({ q: 'squat', limit: 2, cursor: result.nextCursor ?? '' });
    expect(ids(rest)).toEqual(['seed:legs-006']);
    expect(rest.nextCursor).toBeNull();
  });

  it.each([
    ['a name', { q: 'plank' }, ['seed:core-001']],
    ['a body part', { muscleGroup: 'cardio', limit: 2 }, ['seed:cardio-001', 'seed:cardio-002']],
    ['equipment', { equipment: 'cable', limit: 2 }, ['seed:push-007', 'seed:push-010']],
    ['the plain list', { limit: 2 }, ['seed:push-001', 'seed:push-002']],
  ])('%s: every kind of search is covered', async (_n, params, wanted) => {
    upstream = QUOTA_USED;
    await start();
    expect(ids(await search(params as Record<string, string | number>))).toEqual(wanted);
  });
});

describe('the outside service answers', () => {
  it('with rows: the answer is byte for byte the same (as today)', async () => {
    await start();
    const rows = outsideRows(3);
    upstream = answers(rows);
    expect((await get('/exercises/search?q=press&limit=2')).text).toBe(
      JSON.stringify({ items: rows.slice(0, 2), nextCursor: oldCursor(2), total: 3 }),
    );
    expect((await get('/exercises/search?muscleGroup=chest')).text).toBe(
      JSON.stringify({ items: rows, nextCursor: null, total: 3 }),
    );
    expect((await get('/exercises/search?limit=3')).text).toBe(
      JSON.stringify({ items: rows, nextCursor: oldCursor(3), total: 3 }),
    );
  });

  it('with nothing: the built-in list answers', async () => {
    await start();
    expect(ids(await search({ q: 'pallof' }))).toEqual(['seed:core-005']);
    expect(ids(await search({ muscleGroup: 'back', limit: 1 }))).toEqual(['seed:pull-001']);
    expect(ids(await search({ limit: 1 }))).toEqual(['seed:push-001']);
  });

  it('with rows the filters all drop: the built-in list answers', async () => {
    await start();
    upstream = answers(outsideRows(3));
    expect(ids(await search({ q: 'curl', equipment: 'dumbbell' }))).toEqual(['seed:pull-008']);
  });

  it('with nothing, and the built-in list has nothing either: empty (as today)', async () => {
    await start();
    expect(await search({ q: 'zzzz' })).toEqual({ items: [], nextCursor: null, total: 0 });
  });

  it('with nothing after the last page: the list just ends (as today)', async () => {
    await start();
    expect(await search({ limit: 20, cursor: oldCursor(40) })).toEqual({
      items: [],
      nextCursor: null,
      total: 0,
    });
  });
});

describe('paging', () => {
  it('walks the built-in list once, in order, and ends', async () => {
    upstream = QUOTA_USED;
    await start();
    expect(await walk({ limit: 20 })).toEqual(ALL_BUILT_IN);
  });

  it('a built-in cursor stays in the built-in list when the service is back, without asking it', async () => {
    let now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    upstream = QUOTA_USED;
    await start();
    const first = await search({ limit: 20 });
    expect(ids(first)).toEqual(ALL_BUILT_IN.slice(0, 20));
    upstream = answers(outsideRows(20));
    now += 10 * 60_000;
    const asked = fetchStub.mock.calls.length;
    expect(await walk({ limit: 20 }, first.nextCursor ?? '')).toEqual(ALL_BUILT_IN.slice(20));
    expect(fetchStub.mock.calls.length).toBe(asked);
  });

  it('an outside cursor given while the service fails starts at the first built-in row, and ends', async () => {
    await start();
    upstream = answers(outsideRows(20));
    const first = await search({ limit: 20 });
    expect(ids(first)).toEqual(outsideRows(20).map((e) => e.id));
    upstream = QUOTA_USED;
    const rest = await walk({ limit: 20 }, first.nextCursor ?? '');
    expect(rest).toEqual(ALL_BUILT_IN);
  });

  it('a cursor from before this change still means the same row (as today)', async () => {
    await start();
    upstream = answers(outsideRows(5));
    expect(await search({ q: 'press', limit: 2, cursor: oldCursor(2) })).toEqual({
      items: outsideRows(5).slice(2, 4),
      nextCursor: oldCursor(4),
      total: 5,
    });
  });
});

describe('the filters match what the phone sends', () => {
  // The chips in the phone's ExerciseLibraryScreen. exerciseCatalogApi.browse
  // drops every answered row whose own word is not the chip's word.
  const BODY_PARTS = [
    'chest',
    'back',
    'shoulders',
    'upper arms',
    'upper legs',
    'lower legs',
    'waist',
    'cardio',
  ];
  const EQUIPMENT = ['barbell', 'dumbbell', 'body weight', 'cable', 'leverage machine'];

  beforeEach(async () => {
    upstream = QUOTA_USED;
    await start();
  });

  it.each(BODY_PARTS)('body part "%s" has rows, and the phone keeps them all', async (word) => {
    const { items } = await search({ muscleGroup: word, limit: 100 });
    expect(items.length).toBeGreaterThan(0);
    expect(items.filter((e) => e.bodyPart !== word)).toEqual([]);
  });

  it.each(EQUIPMENT)('equipment "%s" has rows, and the phone keeps them all', async (word) => {
    const { items } = await search({ equipment: word, limit: 100 });
    expect(items.length).toBeGreaterThan(0);
    expect(items.filter((e) => e.equipment !== word)).toEqual([]);
  });

  it('"kettlebell" is an honest empty answer: the built-in list has none', async () => {
    expect(await search({ equipment: 'kettlebell', limit: 100 })).toEqual({
      items: [],
      nextCursor: null,
      total: 0,
    });
  });

  it('both chips together', async () => {
    const both = await search({ muscleGroup: 'upper arms', equipment: 'barbell', limit: 100 });
    expect(ids(both)).toEqual(['seed:push-008', 'seed:pull-007']);
  });

  it.each(['squat', 'bench', 'row', 'press', 'curl', 'deadlift', 'plank'])(
    'typing "%s" finds it by name',
    async (word) => {
      const { items } = await search({ q: word, limit: 8 });
      expect(items.length).toBeGreaterThan(0);
      expect(items[0].name.toLowerCase()).toContain(word);
    },
  );

  it('typing finds by muscle and by equipment too (the one search rule, OR-1218-12)', async () => {
    expect(ids(await search({ q: 'biceps' }))).toEqual(['seed:pull-007', 'seed:pull-008']);
    expect(ids(await search({ q: 'cable' }))).toContain('seed:push-007');
  });

  it('answering never changes the list itself, which the program builder also reads', async () => {
    expect((await search({ muscleGroup: 'waist' })).items[0].bodyPart).toBe('waist');
    await search({ equipment: 'leverage machine' });
    expect(JSON.stringify(SEED_EXERCISES)).toBe(LIST_AT_LOAD);
  });
});

describe('asking the outside service again', () => {
  let now: number;
  beforeEach(async () => {
    now = Date.now();
    jest.spyOn(Date, 'now').mockImplementation(() => now);
    await start();
  });

  it('a used-up quota is not asked again on every letter, and a service that is back shows within a minute', async () => {
    upstream = QUOTA_USED;
    for (const typed of ['be', 'ben', 'benc', 'bench']) {
      expect(ids(await search({ q: typed, limit: 8 }))).toContain('seed:push-001');
    }
    expect(fetchStub).toHaveBeenCalledTimes(1);

    upstream = answers(outsideRows(1));
    now += 59_000;
    expect(ids(await search({ q: 'bench', limit: 8 }))).toContain('seed:push-001');
    expect(fetchStub).toHaveBeenCalledTimes(1);

    now += 1_000;
    expect(ids(await search({ q: 'bench', limit: 8 }))).toEqual(['0001']);
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('the very search that failed is asked again after the minute: its built-in answer was not kept', async () => {
    upstream = QUOTA_USED;
    expect(ids(await search({ q: 'plank' }))).toEqual(['seed:core-001']);
    expect(ids(await search({ q: 'plank' }))).toEqual(['seed:core-001']);
    upstream = answers(outsideRows(1));
    now += 60_000;
    expect(ids(await search({ q: 'plank' }))).toEqual(['0001']);
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });

  it('an outside answer already kept is still given during that minute', async () => {
    upstream = answers(outsideRows(2));
    const kept = await search({ q: 'press' });
    upstream = QUOTA_USED;
    expect(ids(await search({ q: 'plank' }))).toEqual(['seed:core-001']);
    expect(await search({ q: 'press' })).toEqual(kept);
  });

  it('an outside "nothing" is kept for the usual 5 minutes, not asked again', async () => {
    expect(ids(await search({ q: 'pallof' }))).toEqual(['seed:core-005']);
    now += 4 * 60_000;
    expect(ids(await search({ q: 'pallof' }))).toEqual(['seed:core-005']);
    expect(fetchStub).toHaveBeenCalledTimes(1);
    now += 2 * 60_000;
    await search({ q: 'pallof' });
    expect(fetchStub).toHaveBeenCalledTimes(2);
  });
});

describe('the log', () => {
  const lines = (): string[] =>
    (['log', 'warn', 'error'] as const).flatMap((level) =>
      jest
        .mocked(Logger.prototype[level])
        .mock.calls.map((args: unknown[]) => args.map((a) => String(a)).join(' '))
        .filter((line) => /exercise/i.test(line)),
    );

  it.each<[string, Upstream, string]>([
    ['429', QUOTA_USED, 'status=429'],
    ['a body that is not a list', answers({ message: QUOTA_BODY }), 'status=200'],
    ['a network error', rejects('TypeError', `fetch failed for ${KEY}`), 'status=none'],
  ])('%s: one line per failed request, with the status only', async (_n, up, wanted) => {
    upstream = up;
    await start();
    jest.mocked(Logger.prototype.log).mockClear();
    await search({ q: 'plank' });
    expect(lines()).toHaveLength(1);
    expect(lines()[0]).toContain(wanted);
    expect(lines()[0]).not.toMatch(/plank|quota|outside-key|fetch failed|rapidapi|https?:/i);
  });
});

describe('one exercise by id', () => {
  it('a program built from built-in rows reads back, without the outside service', async () => {
    upstream = QUOTA_USED;
    await start();
    const { items } = await search({ limit: 100 });
    expect(items).toHaveLength(SEED_EXERCISES.length);
    fetchStub.mockClear();
    for (const row of items) {
      const { status, text } = await get(`/exercises/${encodeURIComponent(row.id)}`);
      expect([status, JSON.parse(text).name]).toEqual([200, row.name]);
    }
    expect(fetchStub).not.toHaveBeenCalled();
  });

  it('an outside id fails and answers as before (as today)', async () => {
    await start();
    upstream = QUOTA_USED;
    expect((await get('/exercises/0001')).status).toBe(500);
    upstream = rejects('AbortError', 'This operation was aborted');
    const slow = await get('/exercises/0001');
    expect([slow.status, JSON.parse(slow.text).code]).toEqual([503, 'EXERCISEDB_TIMEOUT']);
    upstream = answers({});
    expect((await get('/exercises/0001')).status).toBe(404);
  });

  it('an outside id with no key still answers 503 (as today)', async () => {
    await start('');
    const { status, text } = await get('/exercises/0001');
    expect([status, JSON.parse(text).code]).toEqual([503, 'EXERCISEDB_NOT_CONFIGURED']);
  });

  it('a failed search does not stop an outside id from being asked (as today)', async () => {
    await start();
    upstream = QUOTA_USED;
    await get('/exercises/search?q=plank');
    upstream = answers(outsideRow(1));
    const { status, text } = await get('/exercises/0001');
    expect([status, JSON.parse(text).name]).toEqual([200, 'outside move 1']);
  });
});
