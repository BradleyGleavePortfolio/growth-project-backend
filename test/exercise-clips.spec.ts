/**
 * CLIPS-ON-BE: the exercise clips the owner buys play in the app.
 *
 * The two modules are compiled as the app compiles them, over a stand-in of the storage. Each case asks what a phone
 * asks, GET /exercises/:id or GET /exercise-catalog/:idOrSlug, through the controllers. Nothing leaves the machine.
 */
import 'reflect-metadata';
import { spawnSync } from 'node:child_process';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Logger } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test, type TestingModule } from '@nestjs/testing';
import { StorageApiError } from '@supabase/supabase-js';
import type { AuthedRequest } from '../src/auth/auth-request';
import { ExerciseCatalogController } from '../src/exercise-catalog/exercise-catalog.controller';
import { ExerciseCatalogModule } from '../src/exercise-catalog/exercise-catalog.module';
import { ExerciseCatalogService } from '../src/exercise-catalog/exercise-catalog.service';
import { ExerciseLibraryController } from '../src/exercise-library/exercise-library.controller';
import { ExerciseLibraryModule } from '../src/exercise-library/exercise-library.module';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import { SEED_EXERCISES, findSeedById } from '../src/exercise-library/seed-catalog';
import { PrismaService } from '../src/prisma.service';
import { PtmService } from '../src/ptm/ptm.service';
import { SupabaseService } from '../src/supabase/supabase.service';
import { MuxService } from '../src/video/mux.service';

const MINUTE = 60_000;
/** The most a look for a clip may cost a caller. */
const LIMIT = 1_500;
const HOST = 'https://storage.example.invalid';
const link = (file: string) => `${HOST}/sign/exercise-clips/${file}?seconds=3600`;
/** What a failure of the storage says: none of it may reach the log. */
const SAID = `${HOST}/object/list/exercise-clips?apikey=the-service-key`;
const fileOf = (id: string) => `${id.replace('seed:', '')}.mp4`;
const asText = (value: unknown) => JSON.stringify(value);

type Way =
  | 'well'
  | 'throws'
  | 'answers with an error'
  | 'never answers'
  | 'answers after 3 seconds'
  | 'answers after 0.4 seconds';
const FAILURES: Way[] = ['throws', 'answers with an error', 'never answers'];

/** The storage as the server meets it: one bucket, read in pages, and a way to be for each of its two answers. */
class FakeStorage {
  files: string[] | null = [fileOf('push-003')];
  listing: Way = 'well';
  signing: Way = 'well';
  /** Where each page began that was asked for. */
  pages: number[] = [];
  signed: Array<[string, number]> = [];

  getClient() {
    return {
      storage: {
        from: (bucket: string) => ({
          list: (path = '', { limit = 100, offset = 0 } = {}) => {
            this.pages.push(offset);
            const files = bucket === 'exercise-clips' && path === '' ? this.files : null;
            const page = [...(files ?? [])].sort().slice(offset, offset + Math.min(limit, 100));
            return this.answer(
              files ? this.listing : 'answers with an error',
              page.map((name) => ({ name })),
            );
          },
          createSignedUrl: (file: string, seconds: number) => {
            this.signed.push([file, seconds]);
            const there = this.files?.includes(file) ? this.signing : 'answers with an error';
            return this.answer(there, {
              signedUrl: `${HOST}/sign/${bucket}/${file}?seconds=${seconds}`,
            });
          },
          getPublicUrl: (file: string) => ({
            data: { publicUrl: `${HOST}/public/${bucket}/${file}` },
          }),
        }),
      },
    };
  }

  private async answer<T>(way: Way, data: T) {
    if (way === 'throws') throw new TypeError(SAID);
    if (way === 'answers with an error')
      return { data: null, error: new StorageApiError(SAID, 403, '403') };
    if (way === 'never answers') await new Promise(() => undefined);
    if (way === 'answers after 3 seconds') await new Promise((done) => setTimeout(done, 3_000));
    if (way === 'answers after 0.4 seconds') await new Promise((done) => setTimeout(done, 400));
    return { data, error: null };
  }
}

// R75: the repo's typed test double, in place of inline casts.
function stub<T>(value: unknown): T {
  return value as T;
}
const catalogRow = (over: Record<string, unknown> = {}) => ({
  id: 'item_1',
  slug: 'push-up',
  source_ref: 'seed:push-003',
  name: 'Push Up',
  category: 'push',
  primary_muscle: 'pectorals',
  secondary_muscles: [],
  equipment: ['body weight'],
  difficulty: 'beginner',
  instructions: ['Press up.'],
  mux_playback_id: null,
  mux_playback_policy: 'public',
  mux_asset_status: 'none',
  ...over,
});
const MUX_READY = { mux_playback_id: 'pb_1', mux_asset_status: 'ready' };

class Around {}
let app: TestingModule;
let storage: FakeStorage;
let row: ReturnType<typeof catalogRow>;
/** The frozen days of the client, and the client's payments that failed. */
let days: Array<{ id: string; snapshot: { exercises_json: unknown[] } }>;
let unpaid: unknown[];
let mint: jest.Mock;
let warn: jest.SpyInstance;

const byId = (id: string) => app.get(ExerciseLibraryController).getById(id);
const inCatalog = (role = 'student') =>
  app
    .get(ExerciseCatalogController)
    .detail(row.id, stub<AuthedRequest>({ user: { id: 'member-1', role } }));

/** What was answered, and after how long on the clock of the case. */
async function timed<T>(work: Promise<T>): Promise<{ answer: T; ms: number }> {
  const from = Date.now();
  let ms: number | null = null;
  const done = work.finally(() => (ms = Date.now() - from));
  done.catch(() => undefined);
  while (ms === null) {
    if (Date.now() - from > 20_000) throw new Error('nothing was answered within 20 seconds');
    await jest.advanceTimersByTimeAsync(50);
  }
  return { answer: await done, ms };
}

beforeEach(async () => {
  storage = new FakeStorage();
  row = catalogRow();
  [days, unpaid] = [[], []];
  mint = jest.fn(
    ({ playbackId }: { playbackId: string }) => `https://mux.example.invalid/${playbackId}.m3u8`,
  );
  warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  const around = [
    { provide: SupabaseService, useValue: storage },
    { provide: PtmService, useValue: {} },
    {
      provide: ConfigService,
      useValue: { get: (name: string) => (name === 'EXERCISEDB_API_KEY' ? 'k' : undefined) },
    },
    {
      provide: PrismaService,
      useValue: {
        exerciseCatalogItem: {
          findFirst: async () => row,
          findMany: async () => [row],
          count: async () => 1,
        },
        clientWorkoutAssignment: {
          findFirst: async () => null,
          findMany: async ({ where }: { where: unknown }) =>
            days.filter(({ id }) => !asText(where).includes(`"notIn":["${id}"]`)),
        },
        // What the rule on unpaid plans reads (unpaid-plan-pieces.ts): plan-1 gave day-1, and a free package goes on.
        dunningState: { findMany: async () => unpaid, findFirst: async () => unpaid[0] ?? null },
        clientPurchase: { findMany: async () => [{ id: 'free-1', dunning: null }] },
        scheduledDrop: {
          findMany: async () => [
            { id: 'drop-1', client_purchase_id: 'plan-1', materialised_ref: 'day-1' },
          ],
        },
        $transaction: (reads: Array<Promise<unknown>>) => Promise.all(reads),
      },
    },
  ];
  app = await Test.createTestingModule({
    imports: [
      { module: Around, global: true, providers: around, exports: around.map((p) => p.provide) },
      ExerciseLibraryModule,
      ExerciseCatalogModule,
    ],
  })
    .overrideProvider(MuxService)
    .useValue({ mintPlaybackUrl: mint })
    .compile();
  jest.useFakeTimers();
});

afterEach(async () => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  await app.close();
});

describe('GET /exercises/:id', () => {
  it.each(['seed:push-003', 'push-up', 'Press Ups'])(
    'asked for as "%s", the answer carries a signed link to the file that lasts one hour, and all the rest as before',
    async (id) => {
      expect(await byId(id)).toEqual({
        ...findSeedById('seed:push-003'),
        video_url: link('push-003.mp4'),
        video_provider: 'own',
      });
      expect(storage.signed).toEqual([['push-003.mp4', 3600]]);
    },
  );

  it('an exercise without a file is answered to the letter as before', async () => {
    expect(asText(await byId('seed:push-001'))).toBe(asText(findSeedById('seed:push-001')));
    expect(storage.signed).toEqual([]);
  });

  it('an outside id is answered to the letter as before, and the storage is not asked', async () => {
    const outside = {
      id: '0001',
      name: 'outside move',
      gifUrl: 'https://pictures.example.invalid/1.gif',
    };
    jest.spyOn(global, 'fetch').mockImplementation(async () => new Response(asText(outside)));
    expect(asText(await byId('0001'))).toBe(asText(outside));
    expect(storage.pages).toEqual([]);
  });

  it('392 files are read in pages, and each of the 392 exercises has its own', async () => {
    storage.files = SEED_EXERCISES.map((e) => fileOf(e.id));
    const links: Array<string | null | undefined> = [];
    for (const { id } of SEED_EXERCISES) links.push((await byId(id)).video_url);
    expect(links).toEqual(SEED_EXERCISES.map((e) => link(fileOf(e.id))));
    expect(storage.pages).toEqual([0, 100, 200, 300]);
  });
});

describe('the list of files', () => {
  it('101 files: the second page is read, and the one file on it has its link', async () => {
    storage.files = SEED_EXERCISES.map((e) => fileOf(e.id))
      .sort()
      .slice(0, 101);
    const last = storage.files[100];
    expect((await byId(`seed:${last.replace('.mp4', '')}`)).video_url).toBe(link(last));
    expect(storage.pages).toEqual([0, 100]);
  });

  it('a list that answers with an error is told in the log as that error, with its status', async () => {
    storage.listing = 'answers with an error';
    expect((await byId('seed:push-003')).video_url).toBeNull();
    expect(warn.mock.calls).toEqual([
      ['exercise clips: the files were not read (error=StorageApiError status=403)'],
    ]);
  });

  it('50 callers at once make one read, and one more when it is ten minutes old', async () => {
    const fifty = () => Promise.all(Array.from({ length: 50 }, () => byId('seed:push-003')));
    for (const reads of [1, 2]) {
      const answers = await fifty();
      expect(new Set(answers.map((e) => e.video_url))).toEqual(new Set([link('push-003.mp4')]));
      expect(storage.pages).toHaveLength(reads);
      jest.setSystemTime(Date.now() + 10 * MINUTE);
    }
  });

  it('a new file and a removed one count after ten minutes, and nobody reads before', async () => {
    await byId('seed:push-003');
    storage.files = ['push-001.mp4'];
    jest.setSystemTime(Date.now() + 10 * MINUTE - 1);
    expect((await byId('seed:push-001')).video_url).toBeNull();
    expect(storage.pages).toHaveLength(1);
    jest.setSystemTime(Date.now() + 1);
    expect((await byId('seed:push-001')).video_url).toBe(link('push-001.mp4'));
    expect((await byId('seed:push-003')).video_url).toBeNull();
    expect(storage.pages).toHaveLength(2);
  });

  it.each([...FAILURES, 'has no such bucket' as const])(
    'storage that %s: the page is as before within 1500 ms, one warning, and no new try for a minute',
    async (way) => {
      if (way === 'has no such bucket') storage.files = null;
      else storage.listing = way;
      const before = asText(findSeedById('seed:push-003'));
      const first = await timed(byId('seed:push-003'));
      expect(asText(first.answer)).toBe(before);
      expect(first.ms).toBeLessThanOrEqual(LIMIT);
      await jest.advanceTimersByTimeAsync(50_000);
      expect(asText((await timed(byId('seed:push-003'))).answer)).toBe(before);
      expect(storage.pages).toHaveLength(1);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(asText(warn.mock.calls)).not.toMatch(/example|service-key|push-003/);

      storage.files = ['push-003.mp4'];
      storage.listing = 'well';
      await jest.advanceTimersByTimeAsync(20_000);
      expect((await timed(byId('seed:push-003'))).answer.video_url).toBe(link('push-003.mp4'));
    },
  );

  it('an empty bucket is no failure: no link and no warning', async () => {
    storage.files = [];
    expect((await byId('seed:push-003')).video_url).toBeNull();
    expect(warn).not.toHaveBeenCalled();
  });

  it('a slow read keeps nobody waiting and is not lost: the next caller has the link', async () => {
    storage.listing = 'answers after 3 seconds';
    const first = await timed(byId('seed:push-003'));
    expect([first.answer.video_url, first.ms <= LIMIT]).toEqual([null, true]);
    await jest.advanceTimersByTimeAsync(3_000);
    expect((await timed(byId('seed:push-003'))).answer.video_url).toBe(link('push-003.mp4'));
    expect(storage.pages).toHaveLength(1);
  });

  it.each(FAILURES)(
    'read well once, then storage that %s: the older list stays in use',
    async (way) => {
      await byId('seed:push-003');
      storage.listing = way;
      jest.setSystemTime(Date.now() + 10 * MINUTE);
      const later = await timed(byId('seed:push-003'));
      expect(later.answer.video_url).toBe(link('push-003.mp4'));
      expect(later.ms).toBeLessThanOrEqual(LIMIT);
    },
  );

  it('a new read that never answers leaves the older list time for a link that takes 0.4 seconds', async () => {
    await byId('seed:push-003');
    [storage.listing, storage.signing] = ['never answers', 'answers after 0.4 seconds'];
    jest.setSystemTime(Date.now() + 10 * MINUTE);
    const { answer, ms } = await timed(byId('seed:push-003'));
    expect(answer.video_url).toBe(link('push-003.mp4'));
    expect(ms).toBeLessThanOrEqual(LIMIT);
  });

  it.each(FAILURES)(
    'a file is there, but for its link the storage %s: the page is as before in time',
    async (way) => {
      storage.signing = way;
      const { answer, ms } = await timed(byId('seed:push-003'));
      expect(asText(answer)).toBe(asText(findSeedById('seed:push-003')));
      expect(ms).toBeLessThanOrEqual(LIMIT);
      expect(asText(warn.mock.calls)).not.toMatch(/example|service-key|push-003/);
    },
  );
});

describe('GET /exercise-catalog/:idOrSlug', () => {
  it('a row of our list with no Mux video plays the file', async () => {
    expect((await inCatalog()).playbackUrl).toBe(link('push-003.mp4'));
  });

  it('a Mux video that is ready goes first, and the storage is not asked', async () => {
    row = catalogRow(MUX_READY);
    expect((await inCatalog()).playbackUrl).toBe('https://mux.example.invalid/pb_1.m3u8');
    expect(storage.pages).toEqual([]);
  });

  it('a signed Mux video this client may not see is still not given: the file is', async () => {
    row = catalogRow({ ...MUX_READY, mux_playback_policy: 'signed' });
    expect((await inCatalog()).playbackUrl).toBe(link('push-003.mp4'));
    expect(mint).not.toHaveBeenCalled();
    expect((await inCatalog('coach')).playbackUrl).toBe('https://mux.example.invalid/pb_1.m3u8');
  });

  it('a signed Mux video of a day that an unpaid plan closed stays closed, with a file beside it and without', async () => {
    jest.replaceProperty(process, 'env', { ...process.env, FEATURE_DUNNING_V2: 'true' });
    row = catalogRow({ ...MUX_READY, mux_playback_policy: 'signed' });
    days = [{ id: 'day-1', snapshot: { exercises_json: [{ exercise_external_id: row.id }] } }];
    expect((await inCatalog()).playbackUrl).toBe('https://mux.example.invalid/pb_1.m3u8');

    const ago = (n: number) => new Date(Date.now() - n * 24 * 60 * MINUTE);
    const plan = { purchase_id: 'plan-1', purchase: { package: { name: 'Strength' } } };
    unpaid = [
      { ...plan, last_failure_reason: 'card', entered_at: ago(20), locked_out_at: ago(10) },
    ];
    mint.mockClear();
    expect((await inCatalog()).playbackUrl).toBe(link('push-003.mp4'));
    storage.files = [];
    jest.setSystemTime(Date.now() + 10 * MINUTE);
    expect((await inCatalog()).playbackUrl).toBeNull();
    expect(mint).not.toHaveBeenCalled();
  });

  it.each([null, '', 'push-003', 'seed:push-999', 'seed:../push-003'])(
    'a row whose source_ref is %p has no clip, and the storage is not asked',
    async (source_ref) => {
      row = catalogRow({ source_ref });
      expect((await inCatalog()).playbackUrl).toBeNull();
      expect(storage.pages).toEqual([]);
    },
  );

  it.each(FAILURES)('storage that %s: no video, as before, within 1500 ms', async (way) => {
    storage.listing = way;
    const { answer, ms } = await timed(inCatalog());
    expect(answer).toMatchObject({ name: 'Push Up', playbackUrl: null });
    expect(ms).toBeLessThanOrEqual(LIMIT);
  });
});

describe('no link anywhere else', () => {
  it('not in the search with 500 rows, not in the list of the catalog, not in a workout', async () => {
    expect((await byId('seed:push-003')).video_url).toBe(link('push-003.mp4'));
    const found = await app.get(ExerciseLibraryController).search('', '', '', 500);
    expect(asText(found.items)).toBe(asText(SEED_EXERCISES));
    expect(asText(await app.get(ExerciseCatalogController).list({}))).not.toContain(HOST);
    expect(
      (await app.get(ExerciseCatalogService).getPlaybackInfo('item_1'))?.playbackUrl,
    ).toBeNull();
    expect(storage.signed).toHaveLength(1);
  });

  it('not in what Roman reads, and the storage is not asked for it', async () => {
    const read = await app.get(ExerciseLibraryService).getExerciseById('seed:push-003');
    expect(asText(read)).toBe(asText(findSeedById('seed:push-003')));
    expect(storage.pages).toEqual([]);
  });
});

describe('scripts/exercise-clip-names.ts', () => {
  const run = (...args: string[]) =>
    spawnSync(
      process.execPath,
      [require.resolve('ts-node/dist/bin.js'), 'scripts/exercise-clip-names.ts', ...args],
      {
        cwd: resolve(__dirname, '..'),
        encoding: 'utf8',
        timeout: 60_000,
      },
    );
  let folder: string;
  beforeEach(() => (folder = mkdtempSync(join(tmpdir(), 'clips-'))));
  afterEach(() => rmSync(folder, { recursive: true }));

  it('prints the id and the name of all 392 exercises', () => {
    const { stdout, stderr, status } = run();
    expect([stderr, status]).toEqual(['', 0]);
    expect(stdout.trimEnd().split('\n')).toEqual(
      SEED_EXERCISES.map((e) => `${e.id.replace('seed:', '')}  ${e.name}`),
    );
  }, 90_000);

  it('names the one clip a folder is missing and the one file that fits no exercise', () => {
    const files = SEED_EXERCISES.map((e) => fileOf(e.id)).filter((f) => f !== 'push-003.mp4');
    for (const file of [...files, 'Push-003.mp4', '.DS_Store'])
      writeFileSync(join(folder, file), '');
    const { stdout, status } = run(folder);
    expect(stdout.trimEnd().split('\n')).toEqual([
      'Exercises without a clip here: 1 of 392',
      '  push-003.mp4  Push Up',
      'Files that fit no exercise: 1',
      '  Push-003.mp4',
    ]);
    expect(status).toBe(0);
  }, 90_000);

  it('says so when the folder cannot be read', () => {
    const { stdout, stderr, status } = run(join(folder, 'gone'));
    expect([stdout, status]).toEqual(['', 1]);
    expect(stderr).toBe(`This folder cannot be read: ${join(folder, 'gone')}\n`);
  }, 90_000);
});
