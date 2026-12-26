/**
 * LS lens on growth-project-backend#1437: the real storage client over HTTP against a stand-in that speaks the published
 * routes of the storage (object/list, object/sign), the real modules, real sockets and the real clock.
 */
import 'reflect-metadata';
import * as http from 'node:http';
import type { AddressInfo, Socket } from 'node:net';
import { ConsoleLogger, type INestApplication } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { CacheControlInterceptor } from '../src/common/cache-control.interceptor';
import { resolveRowCatalog } from '../src/ai/gateway/workout-builder/row-catalog';
import { ExerciseCatalogController } from '../src/exercise-catalog/exercise-catalog.controller';
import { ExerciseCatalogModule } from '../src/exercise-catalog/exercise-catalog.module';
import { ExerciseCatalogService } from '../src/exercise-catalog/exercise-catalog.service';
import { ExerciseCatalogService as MainCatalogService } from '../src/exercise-catalog/ls-main.service';
import { ExerciseClips } from '../src/exercise-library/exercise-clips';
import { ExerciseLibraryModule } from '../src/exercise-library/exercise-library.module';
import { ExerciseLibraryService } from '../src/exercise-library/exercise-library.service';
import { ExerciseLibraryController as MainLibraryController } from '../src/exercise-library/ls-main.controller';
import { SEED_EXERCISES, findSeedById } from '../src/exercise-library/seed-catalog';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { PrismaService } from '../src/prisma.service';
import { PtmService } from '../src/ptm/ptm.service';
import { SupabaseService } from '../src/supabase/supabase.service';
import { MuxService } from '../src/video/mux.service';

type Way = 'well' | 'hang' | 'half' | 'cut' | 'html' | 'badjson' | 'null' | 'object' | 'refuse' | 'endless' | 'reset';
const KEY = 'the-service-key-of-the-test';
const clipOf = (id: string) => `${id.replace('seed:', '')}.mp4`;
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));

class Storage {
  files: string[] | null = [];
  list: Way = 'well';
  sign: Way = 'well';
  signMs = 0;
  /** Runs after a page was answered, to change the folder between two pages. */
  afterPage: (offset: number) => void = () => undefined;
  asked: string[] = [];
  offsets: number[] = [];
  hungOpen = 0;
  hungClosed = 0;
  private sockets = new Set<Socket>();
  private server = http.createServer((req, res) => void this.answer(req, res));

  async start() {
    this.server.on('connection', (s) => {
      this.sockets.add(s);
      s.on('close', () => this.sockets.delete(s));
    });
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done));
    return `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`;
  }
  async stop() {
    for (const s of this.sockets) s.destroy();
    await new Promise((done) => this.server.close(done));
  }

  private async answer(req: http.IncomingMessage, res: http.ServerResponse) {
    let text = '';
    for await (const chunk of req) text += chunk;
    const path = String(req.url);
    this.asked.push(`${req.method} ${path}`);
    const list = path === '/storage/v1/object/list/exercise-clips';
    const way = list ? this.list : this.sign;
    if (way === 'hang' || way === 'half') {
      this.hungOpen += 1;
      res.on('close', () => (this.hungClosed += 1));
      if (way === 'half') {
        res.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' });
        res.write('[{"name":"push-003.mp4"},');
      }
      return;
    }
    if (way === 'reset') return void req.socket.destroy();
    if (way === 'cut') {
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': '5000' });
      res.write('[{"name":"push-003.mp4"},', () => req.socket.destroy());
      return;
    }
    const send = (status: number, body: string, type = 'application/json') => {
      res.writeHead(status, { 'content-type': type });
      res.end(body);
    };
    const leak = `https://storage.example.org${path}?token=${KEY}`;
    if (way === 'html') return send(502, `<html>${leak} push-003.mp4</html>`, 'text/html');
    if (way === 'refuse')
      return send(400, JSON.stringify({ statusCode: '403', error: leak, message: `${leak} push-003.mp4`, code: leak }));
    if (way === 'badjson') return send(200, `{"x": ${leak}`);
    if (way === 'null') return send(200, 'null');
    if (way === 'object') return send(200, '{}');
    const body = JSON.parse(text || '{}');
    if (list) {
      this.offsets.push(body.offset);
      const from = way === 'endless' ? 0 : body.offset;
      const page = [...(this.files ?? [])].sort().slice(from, from + Math.min(body.limit, 100));
      send(200, JSON.stringify(page.map((name) => ({ name, id: name, metadata: { size: 1 } }))));
      this.afterPage(body.offset);
      return;
    }
    if (this.signMs) await sleep(this.signMs);
    const file = decodeURIComponent(path.replace('/storage/v1/object/sign/exercise-clips/', ''));
    if (!this.files?.includes(file))
      return send(400, JSON.stringify({ statusCode: '404', error: 'not_found', message: 'Object not found' }));
    send(200, JSON.stringify({ signedURL: `/object/sign/exercise-clips/${file}?token=t.${file}.${body.expiresIn}` }));
  }
}

const ROW = {
  id: 'item_1', slug: 'push-up', source_ref: 'seed:push-003', name: 'Push Up', category: 'push', primary_muscle: 'pectorals',
  secondary_muscles: [], equipment: ['body weight'], difficulty: 'beginner', instructions: ['Press up.'],
  mux_playback_id: null, mux_playback_policy: 'public', mux_asset_status: 'none',
};
const ROWS = [
  ROW,
  { ...ROW, id: 'item_2', slug: 'bench', source_ref: 'seed:push-001', mux_playback_id: 'pb_open', mux_asset_status: 'ready' },
  { ...ROW, id: 'item_3', slug: 'ohp', source_ref: 'seed:push-004', mux_playback_id: 'pb_shut', mux_playback_policy: 'signed', mux_asset_status: 'ready' },
  { ...ROW, id: 'item_4', slug: 'nokey', source_ref: 'seed:push-005', mux_playback_id: 'pb_nokey', mux_asset_status: 'ready' },
  { ...ROW, id: 'item_5', slug: 'noref', source_ref: null },
  { ...ROW, id: 'item_6', slug: 'strange', source_ref: 'seed:../secrets/push-003' },
  { ...ROW, id: 'item_7', slug: 'busy', source_ref: 'seed:push-006', mux_playback_id: 'pb_busy', mux_asset_status: 'processing' },
];
const prisma = {
  exerciseCatalogItem: {
    findFirst: async ({ where }: any) => {
      const ask = new Set(where.OR.flatMap((o: any) => Object.values(o)));
      return ROWS.find((r) => ask.has(r.id) || ask.has(r.slug) || (where.OR.length > 2 && ask.has(r.source_ref))) ?? null;
    },
    findMany: async () => ROWS,
    count: async () => ROWS.length,
  },
  clientWorkoutAssignment: { findFirst: async () => null, findMany: async () => [] },
  dunningState: { findMany: async () => [], findFirst: async () => null },
  clientPurchase: { findMany: async () => [] },
  scheduledDrop: { findMany: async () => [] },
  $transaction: (reads: any[]) => Promise.all(reads),
};
const mux = {
  mintPlaybackUrl: ({ playbackId }: any) => {
    if (playbackId === 'pb_nokey') throw new Error('no signing key');
    return `https://mux.example.org/${playbackId}.m3u8`;
  },
};
const guard = {
  canActivate: (ctx: any) => {
    const req = ctx.switchToHttp().getRequest();
    req.user = { id: 'member-1', role: req.headers['x-role'] ?? 'student' };
    return true;
  },
};

class Around {}
async function server(main: boolean): Promise<INestApplication> {
  const around: any[] = [
    main ? { provide: SupabaseService, useValue: {} } : SupabaseService,
    { provide: PtmService, useValue: {} },
    { provide: ConfigService, useValue: { get: () => undefined } },
    { provide: PrismaService, useValue: prisma },
  ];
  const everywhere = { module: Around, global: true, providers: around, exports: around.map((p) => p.provide ?? p) };
  const b = main
    ? Test.createTestingModule({
        imports: [everywhere],
        controllers: [MainLibraryController, ExerciseCatalogController],
        providers: [
          ExerciseLibraryService,
          { provide: MuxService, useValue: mux },
          { provide: ExerciseCatalogService, useClass: MainCatalogService },
        ],
      })
    : Test.createTestingModule({ imports: [everywhere, ExerciseLibraryModule, ExerciseCatalogModule] })
        .overrideProvider(MuxService)
        .useValue(mux);
  const built = await b.setLogger(new ConsoleLogger()).overrideGuard(JwtAuthGuard).useValue(guard).compile();
  const nest = built.createNestApplication();
  nest.useGlobalFilters(new HttpExceptionFilter());
  nest.useGlobalInterceptors(new CacheControlInterceptor());
  await nest.listen(0, '127.0.0.1');
  return nest;
}

const agent = new http.Agent({ keepAlive: false, maxSockets: 500 });
function get(app: INestApplication, path: string, role = 'student') {
  const { port } = app.getHttpServer().address() as AddressInfo;
  const from = performance.now();
  return new Promise<{ status: number; text: string; headers: Record<string, unknown>; ms: number }>((done, fail) => {
    http
      .get({ host: '127.0.0.1', port, path, agent, headers: { 'x-role': role } }, (res) => {
        let text = '';
        res.on('data', (c) => (text += c));
        res.on('end', () => {
          const { date: _d, ...headers } = res.headers;
          done({ status: res.statusCode ?? 0, text, headers, ms: performance.now() - from });
        });
      })
      .on('error', fail);
  });
}
const stampless = (text: string) => text.replace(/"timestamp":"[^"]+"/, '"timestamp":"t"').replace(/"request_id":"[^"]+"/, '"request_id":"r"');

let storage: Storage;
let pr: INestApplication;
let base: string;
let skew = 0;
let said = '';
const loose: unknown[] = [];
const onLoose = (reason: unknown) => void loose.push(reason);
const realNow = Date.now.bind(Date);
const write = { out: process.stdout.write.bind(process.stdout), err: process.stderr.write.bind(process.stderr) };

beforeEach(async () => {
  [skew, said] = [0, ''];
  loose.length = 0;
  process.on('unhandledRejection', onLoose);
  storage = new Storage();
  base = await storage.start();
  process.env.SUPABASE_URL = base;
  process.env.SUPABASE_SERVICE_ROLE_KEY = KEY;
  jest.spyOn(Date, 'now').mockImplementation(() => realNow() + skew);
  const keep = (real: any) => (chunk: any, ...rest: any[]) => {
    said += String(chunk);
    return real('', ...rest.filter((r) => typeof r === 'function'));
  };
  process.stdout.write = keep(write.out) as any;
  process.stderr.write = keep(write.err) as any;
  for (const level of ['log', 'info', 'warn', 'error', 'debug'] as const)
    jest.spyOn(console, level).mockImplementation((...a: unknown[]) => void (said += a.map(String).join(' ')));
  pr = await server(false);
});
afterEach(async () => {
  await storage.stop();
  await pr.close();
  await sleep(20);
  process.stdout.write = write.out;
  process.stderr.write = write.err;
  process.off('unhandledRejection', onLoose);
  jest.restoreAllMocks();
  expect(loose).toEqual([]);
});
const warnings = () => said.split('\n').filter((l) => l.includes('exercise clips:'));
const noLeak = () => {
  expect(said).not.toMatch(/token=|the-service-key|storage\.example/);
  expect(warnings().join(' ')).not.toMatch(/push-003|\.mp4|127\.0|http/);
};

const DOORS = ['/exercises/seed:push-003', '/exercise-catalog/push-up'];
const linkIn = (text: string) => {
  const b = JSON.parse(text);
  return b.video_url ?? b.playbackUrl ?? null;
};
const linkTo = (file: string) => `${base}/storage/v1/object/sign/exercise-clips/${file}?token=t.${file}.3600`;

describe('01 the answers against those of main, status, body and headers', () => {
  const PATHS = [
    ...SEED_EXERCISES.map((e) => `/exercises/${encodeURIComponent(e.id)}`),
    '/exercises/push-up', '/exercises/Press%20Ups', '/exercises/RDL', '/exercises/nothing-like-it', '/exercises/0001', '/exercises/seed:push-999',
    '/exercises/seed:push-003%2F..%2Fpush-001', '/exercises/..%2F..%2Fobject%2Flist%2Fexercise-clips', '/exercises/push-003.mp4', '/exercises/__proto__',
    '/exercises/constructor', '/exercises/%00', '/exercises/SEED:PUSH-003', '/exercises/seed:', '/exercises/search?limit=500', '/exercises/search?q=push&limit=5',
    '/exercises/search?limit=501', '/exercise-catalog', '/exercise-catalog?limit=100', '/exercise-catalog/none', '/exercise-catalog/..%2Fpush-003',
    ...ROWS.flatMap((r) => [`/exercise-catalog/${r.id}`, `/exercise-catalog/${r.slug}`]), '/exercise-catalog/seed:push-003',
  ];
  it.each([
    ['a bucket that is not there, as the published storage answers it (an empty list)', 'well', null],
    ['an empty bucket', 'well', []],
    ['a bucket that is not there, answered with an error', 'refuse', null],
    ['a storage that cuts the line', 'reset', null],
  ] as const)('%s: every answer is to the letter that of main', async (_n, list, files) => {
    storage.list = list;
    storage.files = files as any;
    const main = await server(true);
    const wrong: string[] = [];
    try {
      for (const role of ['student', 'coach'])
        for (const path of PATHS) {
          const [a, b] = [await get(main, path, role), await get(pr, path, role)];
          for (const x of [a, b]) {
            x.text = stampless(x.text);
            if (x.status >= 400) delete x.headers.etag, delete x.headers['content-length'];
          }
          const [m, p] = [a, b].map(({ status, text, headers }) => JSON.stringify({ status, text, headers }));
          if (m !== p) wrong.push(`${role} ${path}\n main ${m.slice(0, 400)}\n pr   ${p.slice(0, 400)}`);
        }
    } finally {
      await main.close();
    }
    expect(wrong).toEqual([]);
    expect(storage.asked.filter((a) => a.includes('/sign/'))).toEqual([]);
    expect(storage.asked.length).toBeLessThanOrEqual(2);
    noLeak();
  }, 120_000);
});

describe('02 what may leave the server', () => {
  it('392 files: each id has its own link for an hour, both doors, private and not kept; nothing else has one', async () => {
    storage.files = [...SEED_EXERCISES.map((e) => clipOf(e.id)), 'secret-notes.mp4', 'price list.pdf', 'push-003.mp4.bak', 'folder'];
    for (const e of SEED_EXERCISES) {
      const r = await get(pr, `/exercises/${e.id}`);
      expect(JSON.parse(r.text)).toEqual({ ...findSeedById(e.id), video_url: linkTo(clipOf(e.id)), video_provider: 'own' });
      expect(r.headers['cache-control']).toBe('private, no-store');
    }
    expect(storage.offsets).toEqual([0, 100, 200, 300]);
    expect(linkIn((await get(pr, '/exercise-catalog/push-up')).text)).toBe(linkTo('push-003.mp4'));
    expect(linkIn((await get(pr, '/exercise-catalog/item_2')).text)).toBe('https://mux.example.org/pb_open.m3u8');
    expect(linkIn((await get(pr, '/exercise-catalog/item_3')).text)).toBe(linkTo('push-004.mp4'));
    expect(linkIn((await get(pr, '/exercise-catalog/item_3', 'coach')).text)).toBe('https://mux.example.org/pb_shut.m3u8');
    expect(linkIn((await get(pr, '/exercise-catalog/item_4')).text)).toBe(linkTo('push-005.mp4'));
    expect(linkIn((await get(pr, '/exercise-catalog/item_7')).text)).toBe(linkTo('push-006.mp4'));
    for (const none of ['item_5', 'item_6']) expect(linkIn((await get(pr, `/exercise-catalog/${none}`)).text)).toBeNull();
    for (const path of ['/exercises/search?limit=500', '/exercises/search?q=push', '/exercise-catalog?limit=100', '/exercises/none-such', '/exercises/push-003.mp4', '/exercises/seed:secret-notes', '/exercises/seed:push-003.mp4.bak']) {
      const { text } = await get(pr, path);
      expect([path, /token=|\/sign\/|\.mp4\?/.test(text)]).toEqual([path, false]);
    }
    const roman = await resolveRowCatalog((id) => pr.get(ExerciseLibraryService).getExerciseById(id), SEED_EXERCISES.slice(0, 30).map((e) => e.id), new Map() as any);
    expect(JSON.stringify([...roman])).not.toContain('token=');
    expect(SEED_EXERCISES.every((e) => e.video_url === null)).toBe(true);
    const signs = storage.asked.filter((a) => !a.includes('/list/'));
    expect(signs.every((a) => /^POST \/storage\/v1\/object\/sign\/exercise-clips\/[a-z]+-\d{3}\.mp4$/.test(a))).toBe(true);
    noLeak();
  }, 60_000);

  it('ids with a slash, two dots, a null byte or the name of a file never reach the storage', async () => {
    storage.files = ['push-003.mp4'];
    await get(pr, DOORS[0]);
    const before = storage.asked.length;
    for (const id of ['seed:push-003%2F..%2Fpush-001', 'seed:..%2F..%2Fdata-exports%2Fa', '%2e%2e%2fpush-003', 'push-003.mp4', 'seed:push-003.mp4', 'seed:push-003%00', 'seed:push-003%3Fdownload', '__proto__', 'seed:__proto__', 'hasOwnProperty'])
      for (const door of ['/exercises/', '/exercise-catalog/']) expect((await get(pr, door + id)).text).not.toContain('token=');
    expect(storage.asked.length).toBe(before);
  });

  it.each(['hang', 'half', 'cut', 'html', 'badjson', 'null', 'object', 'refuse', 'reset'] as Way[])('a list that goes wrong (%s) says nothing in the log or in the answer', async (way) => {
    storage.files = ['push-003.mp4'];
    storage.list = way;
    for (const door of DOORS) {
      const r = await get(pr, door);
      expect([r.status, linkIn(r.text)]).toEqual([200, null]);
      expect(r.ms).toBeLessThan(1_700);
    }
    if (way === 'hang' || way === 'half') await sleep(10_300);
    expect(warnings()).toHaveLength(1);
    write.out(`\n● [ls] ${way}: ${warnings()[0].replace(/^.*exercise clips/, 'exercise clips')}\n`);
    noLeak();
    if (way === 'hang' || way === 'half') expect([storage.hungOpen, storage.hungClosed]).toEqual([1, 1]);
  }, 30_000);

  it.each(['hang', 'half', 'cut', 'html', 'badjson', 'null', 'object', 'refuse', 'reset'] as Way[])('a link that goes wrong (%s) says nothing in the log or in the answer', async (way) => {
    storage.files = ['push-003.mp4'];
    storage.sign = way;
    const got: unknown[] = [];
    for (const door of DOORS) {
      const r = await get(pr, door);
      got.push(linkIn(r.text));
      expect(r.status).toBe(200);
      expect(r.ms).toBeLessThan(1_700);
    }
    write.out(`\n● [ls] sign ${way}: ${JSON.stringify(got)} warnings ${warnings().length} open ${storage.hungOpen - storage.hungClosed}\n`);
    if (way !== 'object') expect(got).toEqual([null, null]);
    noLeak();
  }, 30_000);
});

describe('03 slow, broken, half read, changed, with 50 callers', () => {
  const fifty = () => Promise.all(Array.from({ length: 50 }, (_, i) => get(pr, DOORS[i % 2])));
  const worst = (all: Array<{ ms: number }>) => Math.round(Math.max(...all.map((r) => r.ms)));

  it.each(['hang', 'half'] as Way[])('the list never ends (%s): 50 at once, all within the limit, one read; and with an older list all have a link', async (way) => {
    storage.files = ['push-003.mp4'];
    storage.list = way;
    const first = await fifty();
    expect(first.every((r) => linkIn(r.text) === null)).toBe(true);
    expect(worst(first)).toBeLessThan(1_900);
    expect(storage.asked).toHaveLength(1);
    await sleep(9_500);
    storage.list = 'well';
    skew += 61_000;
    expect((await fifty()).every((r) => linkIn(r.text) === linkTo('push-003.mp4'))).toBe(true);
    storage.list = way;
    skew += 600_000;
    const later = await fifty();
    write.out(`\n● [ls] 50 callers, ${way}: first ${worst(first)} ms, with an older list ${worst(later)} ms\n`);
    expect(later.every((r) => linkIn(r.text) === linkTo('push-003.mp4'))).toBe(true);
    expect(worst(later)).toBeLessThan(1_900);
  }, 60_000);

  it('the links never come: 50 at once are within the limit, and so are the next 50', async () => {
    storage.files = ['push-003.mp4'];
    await get(pr, DOORS[0]);
    storage.sign = 'hang';
    const [a, b] = [await fifty(), await fifty()];
    write.out(`\n● [ls] links hang: ${worst(a)} ms and ${worst(b)} ms, ${storage.hungOpen - storage.hungClosed} requests still open\n`);
    expect(Math.max(worst(a), worst(b))).toBeLessThan(1_900);
  }, 30_000);

  it('the list hangs while other routes and the rows of the builder are read: none of them waits', async () => {
    storage.files = ['push-003.mp4'];
    storage.list = 'hang';
    const waiting = get(pr, DOORS[0]);
    const from = performance.now();
    const rows = await resolveRowCatalog((id) => pr.get(ExerciseLibraryService).getExerciseById(id), SEED_EXERCISES.map((e) => e.id), new Map() as any);
    const search = await get(pr, '/exercises/search?limit=500');
    const list = await get(pr, '/exercise-catalog');
    const ms = performance.now() - from;
    write.out(`\n● [ls] builder's rows ${rows.size}, search and list together ${Math.round(ms)} ms while the storage hangs\n`);
    expect([search.status, list.status]).toEqual([200, 200]);
    expect(ms).toBeLessThan(700);
    await waiting;
  }, 30_000);

  it('a page two that fails keeps the whole older list, and gives nobody a half one', async () => {
    storage.files = SEED_EXERCISES.map((e) => clipOf(e.id));
    await get(pr, DOORS[0]);
    skew += 600_000;
    storage.afterPage = () => (storage.list = 'reset');
    for (const e of [SEED_EXERCISES[0], SEED_EXERCISES[200], SEED_EXERCISES[391]])
      expect(linkIn((await get(pr, `/exercises/${e.id}`)).text)).toBe(linkTo(clipOf(e.id)));
    expect(warnings()).toHaveLength(1);
  }, 30_000);

  it('files put in and taken away between two pages: no exercise ever has the clip of another', async () => {
    const all = SEED_EXERCISES.map((e) => clipOf(e.id)).sort();
    storage.files = [...all];
    storage.afterPage = (offset) => {
      if (offset === 0) storage.files = all.filter((f) => f !== all[0]);
      if (offset === 100) storage.files = [...all, ...Array.from({ length: 5 }, (_, i) => `aaa-00${i}.mp4`)];
    };
    const missing: string[] = [];
    for (const e of SEED_EXERCISES) {
      const got = linkIn((await get(pr, `/exercises/${e.id}`)).text);
      if (got === null) missing.push(e.id);
      else expect(got).toBe(linkTo(clipOf(e.id)));
    }
    write.out(`\n● [ls] changed between pages: ${missing.length} without a link (${missing.join(', ')})\n`);
    storage.afterPage = () => undefined;
    skew += 600_000;
    for (const id of missing) expect(linkIn((await get(pr, `/exercises/${id}`)).text)).toBe(linkTo(clipOf(id)));
  }, 30_000);

  it('a storage that gives the first page for ever: given up after ten seconds, and it is asked no more', async () => {
    storage.files = Array.from({ length: 150 }, (_, i) => `push-${String(i).padStart(3, '0')}.mp4`);
    storage.list = 'endless';
    const r = await get(pr, DOORS[0]);
    expect(linkIn(r.text)).toBeNull();
    expect(r.ms).toBeLessThan(1_900);
    await sleep(10_000);
    const n = storage.offsets.length;
    await sleep(1_500);
    write.out(`\n● [ls] endless pages: ${n} asked in ten seconds, then ${storage.offsets.length - n} more; ${warnings().length} warning\n`);
    expect(storage.offsets.length - n).toBeLessThanOrEqual(1);
    expect(warnings()).toHaveLength(1);
  }, 40_000);

  it('a removed file: no link and no error, before the list is new and after', async () => {
    storage.files = ['push-003.mp4'];
    expect(linkIn((await get(pr, DOORS[0])).text)).toBe(linkTo('push-003.mp4'));
    storage.files = [];
    for (const wait of [0, 600_000]) {
      skew += wait;
      const r = await get(pr, DOORS[0]);
      expect([r.status, linkIn(r.text)]).toEqual([200, null]);
    }
    expect(warnings()).toHaveLength(1);
    noLeak();
  });

  it('a link that takes longer than the caller has: the page is not late and nothing breaks afterwards', async () => {
    storage.files = ['push-003.mp4'];
    storage.signMs = 1_800;
    const r = await get(pr, DOORS[1]);
    expect(linkIn(r.text)).toBeNull();
    expect(r.ms).toBeLessThan(1_700);
    await sleep(600);
    expect(warnings()).toHaveLength(0);
  }, 10_000);

  it('there is one ExerciseClips in the whole server', async () => {
    const seen = new Set([pr.select(ExerciseLibraryModule).get(ExerciseClips), pr.get(ExerciseClips, { strict: false }), (pr.get(ExerciseCatalogService) as any).clips]);
    expect(seen.size).toBe(1);
  });
});
