/** LO attack: the two doors over HTTP, the real storage client against a stand-in server of the storage. */
import 'reflect-metadata';
import { createServer, type Server } from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import type { INestApplication } from '@nestjs/common';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { CacheControlInterceptor } from '../src/common/cache-control.interceptor';
import { IS_PUBLIC_KEY } from '../src/common/decorators/public.decorator';
import { ExerciseCatalogController } from '../src/exercise-catalog/exercise-catalog.controller';
import { ExerciseCatalogModule } from '../src/exercise-catalog/exercise-catalog.module';
import { ExerciseCatalogService as MainCatalogService } from '../src/exercise-catalog/lo-main.service';
import { ExerciseLibraryController } from '../src/exercise-library/exercise-library.controller';
import { ExerciseLibraryController as MainLibraryController } from '../src/exercise-library/lo-main.controller';
import { ExerciseLibraryModule } from '../src/exercise-library/exercise-library.module';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import { SEED_EXERCISES } from '../src/exercise-library/seed-catalog';
import { AppLoggerService } from '../src/observability/app-logger.service';
import { LoggingInterceptor } from '../src/observability/logging.interceptor';
import { MetricsService } from '../src/observability/metrics.service';
import { PrismaService } from '../src/prisma.service';
import { PtmService } from '../src/ptm/ptm.service';
import { SupabaseService } from '../src/supabase/supabase.service';
import { MuxService } from '../src/video/mux.service';

type Way = 'well' | 'hangs' | 'fails' | 'not found';
const KEY = 'service-key-of-the-stand-in';
class Stand {
  files: string[] = [];
  listing: Way = 'well';
  signing: Way = 'well';
  lists: Array<{ bucket: string; body: any }> = [];
  signs: string[] = [];
  other: string[] = [];
  gone = 0;
  open = new Set<Socket>();
  server!: Server;
  async start(): Promise<string> {
    this.server = createServer((req, res) => {
      let text = '';
      req.on('data', (c) => (text += c));
      req.on('end', () => {
        const [, , , , what, bucket, ...rest] = (req.url ?? '').split('?')[0].split('/');
        const file = rest.join('/');
        const send = (code: number, body: unknown) => {
          res.writeHead(code, { 'content-type': 'application/json' });
          res.end(JSON.stringify(body));
        };
        res.on('close', () => { if (!res.writableFinished) this.gone += 1; });
        let way: Way = 'well';
        if (req.method === 'POST' && what === 'list') {
          this.lists.push({ bucket, body: JSON.parse(text) });
          way = this.listing;
        } else if (req.method === 'POST' && what === 'sign') {
          this.signs.push(`${bucket}/${file}`);
          way = this.files.includes(file) ? this.signing : 'not found';
        } else this.other.push(`${req.method} ${req.url}`);
        if (way === 'hangs') return;
        if (way === 'fails') return send(500, { statusCode: '500', error: 'Internal', message: `at ${req.url} with ${KEY}` });
        if (way === 'not found') return send(400, { statusCode: '404', error: 'not_found', message: `no ${req.url}` });
        if (what === 'list') {
          const { limit, offset } = JSON.parse(text);
          return send(200, [...this.files].sort().slice(offset, offset + limit).map((name) => ({ name, id: name })));
        }
        return send(200, { signedURL: `/object/sign/${bucket}/${file}?token=signed.${file}.${JSON.parse(text).expiresIn}` });
      });
    });
    this.server.on('connection', (s) => { this.open.add(s); s.on('close', () => this.open.delete(s)); });
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() {
    for (const s of this.open) s.destroy();
    await new Promise((done) => this.server.close(done));
  }
}

const base = { slug: 'push-up', source_ref: 'seed:push-003', name: 'Push Up', category: 'push', primary_muscle: 'chest',
  secondary_muscles: [], equipment: [], difficulty: 'beginner', instructions: ['x'], mux_playback_id: null,
  mux_playback_policy: 'public', mux_asset_status: 'none' };
const ROWS: Record<string, any> = {
  plain: { ...base, id: 'plain' },
  noref: { ...base, id: 'noref', source_ref: null },
  mux: { ...base, id: 'mux', mux_playback_id: 'pb', mux_asset_status: 'ready' },
  signed: { ...base, id: 'signed', mux_playback_id: 'pb', mux_asset_status: 'ready', mux_playback_policy: 'signed' },
};
const prisma: any = {
  exerciseCatalogItem: {
    findFirst: async ({ where }: any) => ROWS[where.OR[0].id] ?? null,
    findMany: async () => Object.values(ROWS), count: async () => 4 },
  clientWorkoutAssignment: { findFirst: async () => null, findMany: async () => [] },
  dunningState: { findMany: async () => [], findFirst: async () => null },
  clientPurchase: { findMany: async () => [] }, scheduledDrop: { findMany: async () => [] },
  $transaction: (r: any) => Promise.all(r),
};
const mux: any = { mintPlaybackUrl: ({ playbackId, policy }: any) => `https://mux.example.org/${playbackId}.m3u8?${policy}` };
class Around {}
let stand: Stand; let nest: INestApplication; let at: string; let host: string; let said: string[]; let shift = 0;
const keep = { url: process.env.SUPABASE_URL, key: process.env.SUPABASE_SERVICE_ROLE_KEY };

beforeEach(async () => {
  stand = new Stand();
  host = await stand.start();
  process.env.SUPABASE_URL = host;
  process.env.SUPABASE_SERVICE_ROLE_KEY = KEY;
  said = [];
  for (const out of [process.stdout, process.stderr]) jest.spyOn(out, 'write').mockImplementation((t: any) => { said.push(String(t)); return true; });
  for (const m of ['log', 'warn', 'error', 'info'] as const) jest.spyOn(console, m).mockImplementation((...a: any[]) => { said.push(a.map(String).join(' ')); });
  shift = 0;
  const now = Date.now.bind(Date);
  jest.spyOn(Date, 'now').mockImplementation(() => now() + shift);
  const around = [
    { provide: SupabaseService, useValue: new SupabaseService() }, { provide: PtmService, useValue: {} },
    { provide: ConfigService, useValue: { get: () => undefined } }, { provide: PrismaService, useValue: prisma },
  ];
  const app = await Test.createTestingModule({
    imports: [{ module: Around, global: true, providers: around, exports: around.map((p) => p.provide) } as any, ExerciseLibraryModule, ExerciseCatalogModule],
  }).overrideProvider(MuxService).useValue(mux)
    .overrideGuard(JwtAuthGuard).useValue({ canActivate: (c: any) => { const r = c.switchToHttp().getRequest(); r.user = { id: 'm1', role: r.headers['x-role'] ?? 'student' }; return true; } })
    .compile();
  const logger = new AppLoggerService();
  nest = app.createNestApplication({ logger });
  nest.useGlobalInterceptors(new LoggingInterceptor(logger, { recordRequest: () => undefined } as unknown as MetricsService), new CacheControlInterceptor());
  await nest.listen(0, '127.0.0.1');
  said.length = 0; // what the server says while it starts (the sign-in names its issuer) is not the clips'
  at = `http://127.0.0.1:${(nest.getHttpServer().address() as AddressInfo).port}`;
});
const measured: string[] = [];
afterAll(() => { process.stdout.write(`LO-MEASURED ${measured.join(' ; ')}\n`); });
afterEach(async () => {
  jest.restoreAllMocks();
  await stand.stop();
  await nest.close();
  process.env.SUPABASE_URL = keep.url; process.env.SUPABASE_SERVICE_ROLE_KEY = keep.key;
});
const ask = async (path: string, role = 'student') => {
  const from = performance.now();
  const res = await fetch(at + path, { headers: { 'x-role': role } });
  return { text: await res.text(), status: res.status, ms: performance.now() - from, cache: res.headers.get('cache-control') };
};
const mainLibrary = () => new MainLibraryController(new ExerciseLibraryService(new ConfigService()));
const mainCatalog = (id: string, role = 'student') => new MainCatalogService(prisma, mux).getByIdOrSlug(id, { userId: 'm1', role });
const nothingSaid = () => { const all = said.join('\n'); expect(all).not.toMatch(/token=|\.mp4|service-key|127\.0\.0\.1|\/object\//); return all; };

describe('LO: with no clip both doors answer to the letter as main', () => {
  it.each(['an unknown bucket that answers []', 'not found', 'fails', 'an empty bucket'])('%s', async (way) => {
    if (way === 'not found' || way === 'fails') stand.listing = way;
    for (const { id } of SEED_EXERCISES) expect((await ask(`/exercises/${encodeURIComponent(id)}`)).text).toBe(JSON.stringify(await mainLibrary().getById(id)));
    for (const name of ['push-up', 'Press Ups', 'RDL']) expect((await ask(`/exercises/${encodeURIComponent(name)}`)).text).toBe(JSON.stringify(await mainLibrary().getById(name)));
    for (const id of Object.keys(ROWS)) for (const role of ['student', 'coach', 'owner'])
      expect((await ask(`/exercise-catalog/${id}`, role)).text).toBe(JSON.stringify(await mainCatalog(id, role)));
    expect((await ask('/exercises/seed:none-1')).status).toBe(404);
    expect((await ask('/exercise-catalog/none')).status).toBe(404);
    expect(stand.lists).toHaveLength(1);
    expect(stand.signs).toEqual([]);
    const all = nothingSaid();
    expect(all.match(/exercise clips:/g) ?? []).toHaveLength(way === 'not found' || way === 'fails' ? 1 : 0);
  }, 60_000);
});

describe('LO: a full bucket', () => {
  it('each of the 392 plays its own file, all else as main, nothing kept by a cache, nothing in a log', async () => {
    stand.files = [...SEED_EXERCISES.map((e) => `${e.id.slice(5)}.mp4`), 'zzz.mp4', '.emptyFolderPlaceholder'];
    for (const { id } of SEED_EXERCISES) {
      const got = await ask(`/exercises/${encodeURIComponent(id)}`);
      const file = `${id.slice(5)}.mp4`;
      expect(got.text).toBe(JSON.stringify({ ...(await mainLibrary().getById(id)), video_url: `${host}/storage/v1/object/sign/exercise-clips/${file}?token=signed.${file}.3600`, video_provider: 'own' }));
      expect(got.cache).toBe('private, no-store');
    }
    expect(stand.lists.map((l) => [l.bucket, l.body.offset, l.body.limit, l.body.sortBy])).toEqual([0, 100, 200, 300].map((o) => ['exercise-clips', o, 100, { column: 'name', order: 'asc' }]));
    expect(stand.signs).toHaveLength(392);
    expect(stand.other).toEqual([]);
    const door2 = await ask('/exercise-catalog/plain');
    expect([JSON.parse(door2.text).playbackUrl.split('?')[0], door2.cache]).toEqual([`${host}/storage/v1/object/sign/exercise-clips/push-003.mp4`, 'private, no-store']);
    expect(JSON.parse((await ask('/exercise-catalog/noref')).text).playbackUrl).toBeNull();
    expect((await ask('/exercise-catalog/mux')).text).toBe(JSON.stringify(await mainCatalog('mux')));
    expect(JSON.parse((await ask('/exercise-catalog/signed')).text).playbackUrl).toContain('/exercise-clips/push-003.mp4');
    expect((await ask('/exercise-catalog/signed', 'coach')).text).toBe(JSON.stringify(await mainCatalog('signed', 'coach')));
    const signs = stand.signs.length;
    for (const path of ['/exercises/search?limit=500', '/exercises/search?q=push', '/exercise-catalog', '/exercise-catalog?q=push']) expect((await ask(path)).text).not.toMatch(/token=|\/sign\/|\.mp4|"own"/);
    const read = nest.get(ExerciseLibraryService);
    const from = performance.now();
    for (const { id } of SEED_EXERCISES) expect((await read.getExerciseById(id)).video_url).toBeNull();
    expect(performance.now() - from).toBeLessThan(500);
    expect(stand.signs).toHaveLength(signs);
    nothingSaid();
  }, 60_000);

  it('from no bucket to a full one, as on January 1: nothing before, the clip ten minutes later, taken away again', async () => {
    const page = async () => JSON.parse((await ask('/exercises/seed:push-003')).text).video_url;
    expect(await page()).toBeNull();
    stand.files = ['push-003.mp4'];
    shift = 9 * 60_000;
    expect(await page()).toBeNull();
    shift = 10 * 60_000 + 1_000;
    expect(await page()).toContain('/exercise-clips/push-003.mp4?token=');
    stand.files = [];
    expect(await page()).toBeNull(); // the storage refuses the link of a file that is gone
    shift = 21 * 60_000;
    const asked = stand.signs.length;
    expect([await page(), stand.signs.length]).toEqual([null, asked]);
    nothingSaid();
  });

  it('two hundred files exactly: the last page is asked for and is empty', async () => {
    stand.files = SEED_EXERCISES.slice(0, 200).map((e) => `${e.id.slice(5)}.mp4`);
    const last = [...stand.files].sort()[199].replace('.mp4', '');
    expect(JSON.parse((await ask(`/exercises/seed:${last}`)).text).video_provider).toBe('own');
    expect(stand.lists.map((l) => l.body.offset)).toEqual([0, 100, 200]);
  });

  it('the ten files of the lens: right names play their own, a misspelled one and capitals play nothing', async () => {
    stand.files = ['push-001', 'push-002', 'push-004', 'push-005', 'push-006', 'push-007', 'push-008', 'pull-001', 'Push-003', 'pusch-009'].map((f) => `${f}.mp4`);
    const plays = async (id: string) => (JSON.parse((await ask(`/exercises/seed:${id}`)).text).video_url ?? '-').split('?')[0].split('/').pop();
    expect(await Promise.all(['push-001', 'push-008', 'pull-001', 'push-003', 'push-009'].map(plays))).toEqual(['push-001.mp4', 'push-008.mp4', 'pull-001.mp4', '-', '-']);
  });

  it('neither door is open to a person who is not signed in', () => {
    for (const c of [ExerciseLibraryController, ExerciseCatalogController]) {
      expect(Reflect.getMetadata(IS_PUBLIC_KEY, c)).toBeUndefined();
      for (const m of Object.getOwnPropertyNames(c.prototype)) expect(Reflect.getMetadata(IS_PUBLIC_KEY, (c.prototype as any)[m])).toBeUndefined();
    }
  });
});

describe('LO: the storage hangs, 50 callers', () => {
  it('while the files are read: in time, one read, given up after ten seconds, then nobody waits for a minute', async () => {
    stand.listing = 'hangs';
    const loose: unknown[] = [];
    process.on('unhandledRejection', (e) => loose.push(e));
    const fifty = () => Promise.all(Array.from({ length: 50 }, (_, i) => ask(i % 2 ? '/exercises/seed:push-003' : '/exercise-catalog/plain')));
    const first = await fifty();
    const want = [JSON.stringify(await mainCatalog('plain')), JSON.stringify(await mainLibrary().getById('seed:push-003'))];
    first.forEach((r, i) => expect(r.text).toBe(want[i % 2]));
    expect(Math.max(...first.map((r) => r.ms))).toBeLessThan(1_700);
    expect([stand.lists.length, stand.gone]).toEqual([1, 0]);
    measured.push(`50 callers, the read hangs: slowest ${Math.round(Math.max(...first.map((r) => r.ms)))} ms`);
    await new Promise((done) => setTimeout(done, 10_500));
    expect(stand.gone).toBe(1); // the call to the storage was let go
    expect(loose).toEqual([]);
    const later = await fifty();
    expect(Math.max(...later.map((r) => r.ms))).toBeLessThan(500);
    expect(stand.lists).toHaveLength(1);
    expect(said.join('\n').match(/exercise clips:/g)).toHaveLength(1);
    nothingSaid();
    [stand.listing, stand.files] = ['well', ['push-003.mp4']];
    shift = 61_000;
    expect(JSON.parse((await ask('/exercises/seed:push-003')).text).video_provider).toBe('own');
  }, 60_000);

  it('while the link is made: in time, as main; what stays open behind it', async () => {
    stand.files = ['push-003.mp4'];
    await ask('/exercises/seed:push-003');
    stand.signing = 'hangs';
    const all = await Promise.all(Array.from({ length: 50 }, () => ask('/exercises/seed:push-003')));
    const want = JSON.stringify(await mainLibrary().getById('seed:push-003'));
    all.forEach((r) => expect(r.text).toBe(want));
    expect(Math.max(...all.map((r) => r.ms))).toBeLessThan(1_900);
    measured.push(`50 callers, the link hangs: slowest ${Math.round(Math.max(...all.map((r) => r.ms)))} ms`);
    await new Promise((done) => setTimeout(done, 11_000));
    const left = stand.signs.length - 1 - stand.gone;
    nothingSaid();
    measured.push(`of 50 link calls that hang, still open after 11 s: ${left}`);
  }, 60_000);
});
