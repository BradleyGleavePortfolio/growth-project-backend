/**
 * CHAT-PHOTO-BE (#203-D117 op 1): a coach and a client send each other one to three photos in their chat. The rules
 * are src/messaging/chat-photos.ts.
 *
 * The real chat routes run over real HTTP on a replayed Postgres, with the real services, scope and block rules, photo
 * store, erasure ledger, pipe and filter; only the sign-in, pushes, pings, the audit writer and storage are replaced.
 * Made-up people: head coach H with team member S, coach N, new clients per case. Runs in rls-live-tests.
 * Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import {
  type ExecutionContext,
  type INestApplication,
  Logger,
  UnauthorizedException,
  ValidationPipe,
} from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { PrismaClient } from '@prisma/client';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import {
  CommunityImageStore,
  isAttachableMealKey,
  isPublishableImageKey,
  mintImageKey,
  mintMealImageKey,
  sentImageKey,
} from '../../src/community/images/community-image-store';
import { recordVoiceErasures, VoiceErasureService } from '../../src/community/voice/voice-erasure';
import { VoiceUploadProvider } from '../../src/community/voice/voice-upload.provider';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessagingModule } from '../../src/messaging/messaging.module';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { PrismaService } from '../../src/prisma.service';
import { TimeOffersService } from '../../src/scheduling/time-offer';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { JFIF, jpeg, LOCATED } from '../community/images/jpeg-fixtures';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

jest.mock('jose', () => ({ createRemoteJWKSet: jest.fn(), jwtVerify: jest.fn(), errors: {} }));

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('chat-photos-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}
/** Two sends at the same moment need a connection each; the runner's URL allows one. */
const POOL_URL = DB_URL.replace(/connection_limit=\d+/, 'connection_limit=6');

type Json = Record<string, unknown>;
type Stored = { bytes: number[]; type?: string; size?: number };
type Photo = { key: string; width: number; height: number };
type Person = { id: string; role: 'coach' | 'student'; chat: string };
type Seen = { photos: Array<{ url: string | null }>; expires_at: string };
type Message = { id: string; body: string; card: { snapshot: Seen } | null; reply_to: Json | null };

const JPEG: Stored = { bytes: jpeg(JFIF) };
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const LINK_DIES = Math.floor(Date.now() / 1000) + 7200;
const LINK_TOKEN = `h.${Buffer.from(JSON.stringify({ exp: LINK_DIES })).toString('base64url')}.s`;
const linkTo = (key: string, seconds = 900) => `https://s.test/sign/${key}?seconds=${seconds}`;

/** Storage: its files by key, each call it got, and what goes wrong. */
const files = new Map<string, Stored>();
let calls: string[] = [];
/** These calls get no answer. */
let down: RegExp | null = null;
/** Runs once, right before the first call it names. */
let meanwhile: { at: RegExp; run: () => Promise<unknown> } | null = null;
/** So many reads of a file wait for each other: their sends then save at the same moment. */
let together = 0;
const waiting: Array<() => void> = [];

/**
 * The answers of storage-js 2.108.1, as src/community/voice/__tests__/voice-erasure-verification.spec.ts reads them
 * from the real client: StorageApiError (HTTP status, the body's code) or, without an answer, StorageUnknownError.
 */
const ask = async (call: string, answer: () => unknown) => {
  const now = meanwhile;
  if (now?.at.test(call)) {
    meanwhile = null;
    await now.run();
  }
  calls.push(call);
  try {
    if (down?.test(call))
      throw Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' });
    return { data: answer(), error: null };
  } catch (error) {
    return { data: null, error };
  }
};
const refuse = (statusCode: string, message: string) => {
  throw Object.assign(new Error(message), { name: 'StorageApiError', status: 400, statusCode });
};
const fileAt = (key: string) => files.get(key) ?? refuse('404', 'Object not found');
const bucket = {
  createSignedUploadUrl: (key: string) =>
    ask(`link ${key}`, () => ({ signedUrl: `https://s.test/upload/${key}`, token: LINK_TOKEN })),
  createSignedUrl: (key: string, life: number) =>
    ask(`sign ${key}`, () => ({ signedUrl: linkTo(key, life) })),
  createSignedUrls: (keys: string[], life: number) =>
    ask(`sign-all ${keys.join(' ')}`, () =>
      keys.map((path) => ({ error: null, path, signedUrl: linkTo(path, life) })),
    ),
  info: (key: string) =>
    ask(`info ${key}`, () => {
      const { bytes, type = 'image/jpeg', size = bytes.length } = fileAt(key);
      return { size, contentType: type };
    }),
  copy: (from: string, to: string) =>
    ask(`copy ${from}`, () => {
      if (files.has(to)) refuse('409', 'The resource already exists');
      files.set(to, fileAt(from));
    }),
  remove: (keys: string[]) =>
    ask(`remove ${keys.join(' ')}`, () =>
      keys.filter((key) => files.delete(key)).map((name) => ({ name })),
    ),
};
const getBucket = async (id: string) => ({ data: { id, name: id }, error: null });
const ping = jest.fn(async (_chat: { clientId: string }, _event: string) => undefined);
const push = jest.fn(async (_to: string, _about: { threadId: string }) => undefined);
const audit = jest.fn(async (_row: Record<string, string> & { metadata: Json }) => undefined);
const supabase = {
  getClient: () => ({ storage: { from: () => bucket, getBucket } }),
  pingChat: ping,
};
const network = global.fetch;
const fetchOrRead: typeof fetch = async (input, init) => {
  if (!String(input).startsWith('https://s.test/')) return network(input, init);
  const key = new URL(String(input)).pathname.replace('/sign/', '');
  const { error } = await ask(`read ${key}`, () => null);
  if (error) throw error;
  if (together) {
    await new Promise<void>((go) => {
      if (waiting.push(go) === together) waiting.splice(0).forEach((next) => next());
    });
  }
  return new Response(Uint8Array.from(files.get(key)?.bytes ?? []));
};

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-BE: photos in the coach and client chat', () => {
  const db = new PrismaClient({ datasources: { db: { url: POOL_URL } } });
  const [H, S, N] = [randomUUID(), randomUUID(), randomUUID()];
  let app: INestApplication;
  let url = '';
  /** Every answer (but an upload link's, which holds its new key) and every log line. */
  const said: string[] = [];

  const person = async (role: Person['role'], coach_id: string | null, id = randomUUID()) => {
    const email = `cpb-${id}`;
    await db.user.create({ data: { id, supabase_id: id, email, name: 'Test', role, coach_id } });
    return id;
  };
  const coachOf = (id: string, client: string) =>
    ({ id, role: 'coach', chat: `/coach/clients/${client}/messages` }) as const;
  /** A new client of H with S on their team: one chat, three people. */
  const newChat = async () => {
    const id = await person('student', H);
    const team = { head_coach_id: H, sub_coach_id: S, client_id: id };
    await db.subCoachAssignment.create({ data: team });
    const client: Person = { id, role: 'student', chat: '/messages' };
    return { id, client, coach: coachOf(H, id), team: coachOf(S, id) };
  };
  const call = async (who: Person | null, method: string, path: string, body?: object) => {
    const signedIn = who && { 'x-person': who.id, 'x-role': who.role };
    const headers = { 'content-type': 'application/json', ...signedIn };
    const res = await fetch(`${url}${path}`, { method, headers, body: JSON.stringify(body) });
    const text = await res.text();
    if (!path.endsWith('upload-url')) said.push(text);
    return { status: res.status, body: cast<Json>(JSON.parse(text)) };
  };
  const link = (who: Person | null, chat = who?.chat, mime = 'image/jpeg') =>
    call(who, 'POST', `${chat}/photos/upload-url`, { mime, size_bytes: 5 });
  /** Asks for a link and puts `file` there (null: the link is never used). */
  const photo = async (who: Person, file: Stored | null = JPEG): Promise<Photo> => {
    const key = String((await link(who)).body.key);
    if (file) files.set(key, file);
    return { key, width: 800, height: 600 };
  };
  const send = (who: Person | null, photos: unknown, more: Json = {}, chat = who?.chat) =>
    call(who, 'POST', `${chat}`, { photos, client_message_id: randomUUID(), ...more });
  const page = async (who: Person) =>
    cast<Message[]>((await call(who, 'GET', `${who.chat}?limit=50`)).body);
  const act = (who: Person, method: string, id: unknown, body?: object) =>
    call(who, method, `${who.chat}/${id}`, body);
  const saved = (client_id: string) => db.coachMessage.count({ where: { client_id } });
  const copies = (photos: Photo[]) => photos.map((p) => files.has(sentImageKey(p.key)));
  const both = (photos: Photo[]) => photos.flatMap((p) => [p.key, sentImageKey(p.key)]).sort();
  const ledger = (keys: string[], kind = 'image_object') => {
    const where = { kind, target: { in: keys } };
    return db.communityVoiceErasure.findMany({ where, orderBy: { target: 'asc' } });
  };
  /** Pushes, pings and audit rows of sends in this chat, once the last push had time to leave. */
  const told = async (client: string) => {
    await new Promise((done) => setTimeout(done, 150));
    const audits = audit.mock.calls.map(([row]) => row);
    return [
      push.mock.calls.filter(([, p]) => p.threadId === client).length,
      ping.mock.calls.filter(([c, e]) => c.clientId === client && e === 'new-message').length,
      audits
        .filter((a) => a.action === 'messaging.sent')
        .filter((a) => [a.actorId, a.targetUserId].includes(client))
        .map((a) => a.metadata),
    ];
  };
  const ONCE = [1, 1, [expect.anything()]];
  const nothingFor = async (client: string, photos: Photo[]) => {
    expect([await saved(client), copies(photos)]).toEqual([0, photos.map(() => false)]);
    expect(await told(client)).toEqual([0, 0, []]);
  };
  const refused = (status: number, code: string, more: Json = {}) => ({
    status,
    body: expect.objectContaining({ code, message: expect.stringMatching(/^[A-Z].+\.$/), ...more }),
  });
  const bad = (why: string) => refused(422, `messaging.photo.${why}`, { error: 'invalid_image' });
  const NO_STORAGE = refused(503, 'messaging.photo.storage_unavailable', { error: 'unavailable' });

  beforeAll(async () => {
    process.env.VOICE_KEY_SIGNING_SECRET = 'made-up-secret-for-chat-photo-tests';
    jest.spyOn(global, 'fetch').mockImplementation(fetchOrRead);
    await person('coach', null, H);
    await person('coach', null, N);
    await person('coach', H, S);
    await db.teamSubCoachAssignment.create({ data: { head_coach_id: H, sub_coach_id: S } });
    const quiet = () =>
      new Proxy<Record<PropertyKey, unknown>>(
        {},
        { get: (t, k) => (k === 'then' ? undefined : (t[k] ??= jest.fn(async () => undefined))) },
      );
    const signIn = (ctx: ExecutionContext) => {
      const req = ctx.switchToHttp().getRequest();
      req.user = { id: req.headers['x-person'], role: req.headers['x-role'] };
      if (!req.user.id) throw new UnauthorizedException();
      return true;
    };
    const module = await Test.createTestingModule({
      controllers: Reflect.getMetadata('controllers', MessagingModule),
      providers: [
        ...Reflect.getMetadata('providers', MessagingModule),
        { provide: PrismaService, useValue: db },
        { provide: SupabaseService, useValue: supabase },
        { provide: AuditService, useValue: { write: audit } },
        { provide: MessageReceivedEmitter, useValue: { emit: push } },
        { provide: TimeOffersService, useValue: new TimeOffersService(cast(db)) },
        MessagesSafetyService,
        SubCoachScopeService,
      ],
    })
      .useMocker(quiet)
      .overrideGuard(JwtAuthGuard)
      .useValue({ canActivate: signIn })
      .compile();
    app = module.createNestApplication();
    const line = (...words: unknown[]) => void said.push(`log: ${words.join(' ')}`);
    Logger.overrideLogger({ log: line, warn: line, error: line, debug: line, verbose: line });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    url = await app.getUrl();
  }, 60_000);
  beforeEach(() => {
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
    delete process.env.FEATURE_COACH_BROADCASTS;
    [calls, down, meanwhile, together] = [[], null, null, 0];
  });
  afterAll(async () => {
    delete process.env.FEATURE_MESSAGING_CORE_V2;
    delete process.env.VOICE_KEY_SIGNING_SECRET;
    jest.restoreAllMocks();
    await app?.close();
    await db.$disconnect();
  });

  it.each<[string, 'client' | 'coach' | 'team', number, string | null, string]>([
    ['a client, one with words', 'client', 1, ' Is this deep enough? ', 'Is this deep enough?'],
    ['a client, three without', 'client', 3, null, '3 photos'],
    ['a coach, one without', 'coach', 1, null, 'Photo'],
    ['a coach, three with words', 'coach', 3, 'Like this', 'Like this'],
    ['a team member, two without', 'team', 2, null, '2 photos'],
  ])('%s: all three people of the chat see them', async (_name, side, n, body, line) => {
    const chat = await newChat();
    const photos: Photo[] = [];
    while (photos.length < n) photos.push(await photo(chat[side]));
    const words = body !== null;
    const sent = await send(chat[side], photos, words ? { body } : {});
    const seen = photos.map((p) => ({ url: linkTo(sentImageKey(p.key)), width: 800, height: 600 }));
    const snapshot = { photos: seen, expires_at: expect.any(String), words };
    const card = { card_type: 'photo', ref_id: null, snapshot };
    expect(sent).toMatchObject({ status: 201, body: { body: line, sender_id: chat[side].id } });
    expect(sent.body.card).toEqual(card);
    for (const reader of [chat.client, chat.coach, chat.team]) {
      const [message, ...older] = await page(reader);
      expect([message.id, message.body, message.card]).toEqual([sent.body.id, line, card]);
      expect(older).toEqual([]);
    }
    const dies = Date.parse(cast<Message>(sent.body).card?.snapshot.expires_at ?? '');
    expect(Math.abs(dies - Date.now() - 900_000)).toBeLessThan(30_000);
    const where = { message_id: String(sent.body.id) };
    const size = { width: 800, height: 600, size_bytes: JPEG.bytes.length };
    expect(await db.coachMessageCard.findUnique({ where })).toMatchObject({
      card_type: 'photo',
      ref_id: null,
      snapshot: { photos: photos.map((p) => ({ key: sentImageKey(p.key), ...size })), words },
    });
    const metadata = {
      message_kind: 'photo',
      photo_count: n,
      body_length: words ? line.length : 0,
    };
    expect(await told(chat.id)).toEqual([1, 1, [{ ...metadata, voice_duration_sec: null }]]);
  });

  it('a photo as a reply, then quoted, pinned and in both inboxes: its line of words', async () => {
    const { id, client, coach } = await newChat();
    const first = await call(coach, 'POST', coach.chat, { body: 'Show me the plate' });
    const sent = await send(client, [await photo(client)], { reply_to_id: first.body.id });
    await call(coach, 'POST', coach.chat, { body: 'Good', reply_to_id: sent.body.id });
    const [answer, message] = await page(coach);
    expect(message.reply_to).toMatchObject({ id: first.body.id, preview: 'Show me the plate' });
    expect(answer.reply_to).toMatchObject({ id: sent.body.id, kind: 'text', preview: 'Photo' });
    await act(coach, 'POST', `${sent.body.id}/pin`);
    const pins = (await call(client, 'GET', '/messages/pins')).body.items;
    expect(pins).toEqual([expect.objectContaining({ id: sent.body.id, body: 'Photo' })]);
    await send(client, [await photo(client), await photo(client)]);
    const inboxes = [
      await call(coach, 'GET', '/coach/messages/inbox?limit=100'),
      await call(client, 'GET', '/messages/inbox'),
    ];
    for (const { body } of inboxes) {
      const last_message = expect.objectContaining({ kind: 'text', preview: '2 photos' });
      expect(body.items).toContainEqual(expect.objectContaining({ client_id: id, last_message }));
    }
  });

  /** Messages with these photo cards as they lie in the table, oldest first. */
  const stored = async (id: string, snapshots: unknown[]) => {
    for (const snapshot of snapshots) {
      const card = { create: { card_type: 'photo', snapshot: cast<object>(snapshot) } };
      const data = { coach_id: H, client_id: id, sender_id: id, body: 'Kept', card };
      await db.coachMessage.create({ data });
    }
  };
  const copyOf = (owner: string) => ({
    key: sentImageKey(mintImageKey(owner, randomUUID())),
    width: 1,
    height: 1,
    size_bytes: 1,
  });

  it('a page of 50 photo messages asks storage once, a page of words not at all', async () => {
    process.env.FEATURE_COACH_BROADCASTS = 'true';
    const { id, client, coach } = await newChat();
    await call(client, 'POST', '/messages', { body: 'Words' });
    expect([(await page(coach)).length, calls]).toEqual([1, []]);
    await stored(
      id,
      Array.from({ length: 50 }, () => ({ photos: [copyOf(id)], words: true })),
    );
    const urls = (await page(coach)).map((m) => m.card?.snapshot.photos[0].url);
    expect([urls.length, urls.every(Boolean), calls.length]).toEqual([50, true, 1]);
    // Storage does not sign: the photo keeps its place, without a link.
    down = /^sign-all/;
    const [{ card }] = await page(coach);
    expect(card?.snapshot.photos).toEqual([{ url: null, width: 1, height: 1 }]);
  });

  it('a damaged card, or a key outside its sender folder: no card, no link, the words stay', async () => {
    const { id, client } = await newChat();
    const good = copyOf(id);
    const damaged: unknown[] = [
      {},
      { photos: [], words: true },
      { photos: [good] },
      { photos: [good, good, good, good], words: true },
      { photos: [{ ...good, width: 'wide' }], words: true },
      { photos: [copyOf(H)], words: true },
      { photos: [good, { ...good, key: mintImageKey(id, randomUUID()) }], words: true },
      { photos: [{ ...good, key: `${id}/../${good.key}` }], words: true },
    ];
    await stored(id, [...damaged, { photos: [good], words: true }]);
    const [newest, ...rest] = await page(client);
    const seen = [{ url: linkTo(good.key), width: 1, height: 1 }];
    expect(newest.card?.snapshot.photos).toEqual(seen);
    expect(rest.map((m) => [m.body, m.card])).toEqual(damaged.map(() => ['Kept', null]));
    const store = new CommunityImageStore(cast(supabase));
    expect(await store.createSignedDownloads([{ key: good.key, ownerId: H }])).toEqual(new Map());
    expect(calls).toEqual([`sign-all ${good.key}`]);
  });

  it('the same send again, also with new uploads, answers the first message', async () => {
    const { id, client, coach } = await newChat();
    for (const who of [client, coach]) {
      const more = { client_message_id: randomUUID() };
      const [photos, anew] = [[await photo(who)], [await photo(who)]];
      const first = await send(who, photos, more);
      const { snapshot } = cast<{ card: { snapshot: Seen } }>(first.body).card;
      for (const again of [await send(who, photos, more), await send(who, anew, more)]) {
        const card = { snapshot: { photos: snapshot.photos } };
        expect(again).toMatchObject({ status: 201, body: { id: first.body.id, card } });
      }
      expect([...copies(photos), ...copies(anew)]).toEqual([true, false]);
    }
    expect(await told(id)).toEqual([2, 2, [expect.anything(), expect.anything()]]);
  });

  it('twice at the same moment: one message, one push, one copy', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const more = { client_message_id: randomUUID() };
    together = 2;
    const [a, b] = await Promise.all([send(client, photos, more), send(client, photos, more)]);
    expect([a.status, b.status, a.body.id]).toEqual([201, 201, b.body.id]);
    expect([await saved(id), copies(photos), await told(id)]).toEqual([1, [true], ONCE]);
    expect(await ledger(both(photos))).toEqual([]);
  });

  it('one upload in two messages at the same moment: one is sent and keeps its photo', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    together = 2;
    const answers = await Promise.all([send(client, photos), send(client, photos)]);
    const [won, lost] = answers.sort((a, b) => a.status - b.status);
    expect([won.status, lost]).toEqual([201, bad('key_used')]);
    expect([await saved(id), copies(photos), await told(id)]).toEqual([1, [true], ONCE]);
    expect(await ledger(both(photos))).toEqual([]);
  });

  it('a send that finds its photo used by its own earlier try answers that message', async () => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const more = { client_message_id: randomUUID() };
    let first: Json = {};
    const run = async () => (first = (await send(client, photos, more)).body);
    meanwhile = { at: /^info .*\.sent\.jpg/, run };
    const second = await send(client, photos, more);
    expect([second.status, second.body.id]).toEqual([201, first.id]);
    expect([await saved(id), await told(id)]).toEqual([1, ONCE]);
  });

  type Transaction = (run: (tx: unknown) => Promise<unknown>, options: object) => Promise<unknown>;
  it.each<[string, (real: Transaction) => Transaction, number]>([
    [
      'saved, but its answer was lost: the message stands with its photo',
      (real) => async (run, options) => {
        await real(run, options);
        throw new Error('connection closed');
      },
      201,
    ],
    [
      'the copies took too long: nothing is saved and the copies go',
      (real) => (run, options) =>
        real(async (tx) => {
          await run(tx);
          throw Object.assign(new Error('transaction closed'), { code: 'P2028' });
        }, options),
      503,
    ],
  ])('%s', async (_name, ending, status) => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    const prisma = cast<{ $transaction: Transaction }>(db);
    const real = prisma.$transaction.bind(db);
    jest.spyOn(prisma, '$transaction').mockImplementationOnce(ending(real));
    expect((await send(client, photos)).status).toBe(status);
    if (status === 503) await nothingFor(id, photos);
    else expect([await saved(id), copies(photos), await told(id)]).toEqual([1, [true], ONCE]);
  });

  it.each<[string, (chat: Awaited<ReturnType<typeof newChat>>, own: string) => unknown]>([
    ['a key of a meal', ({ id }) => mintMealImageKey(id)],
    ['a key of a space', ({ id }) => mintImageKey(id, randomUUID())],
    ['a key of the other person', async ({ coach }) => (await photo(coach)).key],
    ['a changed key', (_chat, own) => own.replace(/.\.jpg/, (c) => `${c[0] === '0' ? 1 : 0}.jpg`)],
    ['the key of a copy', (_chat, own) => sentImageKey(own)],
    ['one key twice in one send', (_chat, own) => own],
    [
      'a key of 11 minutes ago',
      async ({ client }) => {
        const then = Date.now() - 11 * 60_000;
        const clock = jest.spyOn(Date, 'now').mockImplementation(() => then);
        return (await photo(client).finally(() => clock.mockRestore())).key;
      },
    ],
  ])('%s is refused, and no file is touched', async (_name, keyOf) => {
    const chat = await newChat();
    const good = await photo(chat.client);
    const key = String(await keyOf(chat, good.key));
    files.set(key, JPEG);
    const held = [...files.keys()];
    expect(await send(chat.client, [good, { ...good, key }])).toEqual(bad('key_invalid'));
    expect([await saved(chat.id), [...files.keys()]]).toEqual([0, held]);
    files.delete(sentImageKey(good.key));
    await nothingFor(chat.id, [good]);
    // Nor the other way round: a key of this chat is none of a meal or a space.
    const space = good.key.split('/')[1].slice(0, 36);
    expect(isAttachableMealKey(good.key, chat.id)).toBe(false);
    expect(isPublishableImageKey(good.key, chat.id, space)).toBe(false);
  });

  const erasure = (target: string) =>
    recordVoiceErasures(db, [{ kind: 'image_object', target }], 'author_delete');
  it.each<[string, (key: string) => unknown]>([
    ['an open erasure of its copy', (key) => erasure(sentImageKey(key))],
    ['an open erasure of the upload', (key) => erasure(key)],
    [
      'a finished erasure',
      async (key) => {
        const [{ id }] = await erasure(key);
        const data = { completed_at: new Date() };
        await db.communityVoiceErasure.update({ where: { id }, data });
      },
    ],
    ['a copy in storage', (key) => files.set(sentImageKey(key), JPEG)],
  ])('%s: the photo counts as used, before its file is read', async (_name, use) => {
    const { id, client } = await newChat();
    const photos = [await photo(client)];
    await use(photos[0].key);
    const held = [...files.keys()];
    expect(await send(client, photos)).toEqual(bad('key_used'));
    expect([await saved(id), [...files.keys()]]).toEqual([0, held]);
    expect(calls.filter((c) => /^(read|sign|remove)/.test(c))).toEqual([]);
  });

  it('a photo that was sent, and one whose message was deleted, cannot be sent again', async () => {
    const { client } = await newChat();
    const photos = [await photo(client)];
    const first = await send(client, photos);
    expect([await send(client, photos), copies(photos)]).toEqual([bad('key_used'), [true]]);
    await act(client, 'DELETE', first.body.id);
    files.set(photos[0].key, JPEG);
    expect(await send(client, photos)).toEqual(bad('key_used'));
  });

  it.each<[string, Stored | null, string]>([
    ['a PNG named JPEG', { bytes: PNG }, 'not_jpeg'],
    ['a PNG', { bytes: PNG, type: 'image/png' }, 'not_jpeg'],
    ['a photo with a location', { bytes: LOCATED['GPS in EXIF, big endian'] }, 'has_location'],
    ['10 MB and one byte', { ...JPEG, size: 10 * 1024 * 1024 + 1 }, 'too_large'],
    ['a link never used', null, 'missing'],
  ])('%s as the second photo: it goes, the first can be sent again', async (_name, file, why) => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client, file)];
    const more = { client_message_id: randomUUID() };
    expect(await send(client, photos, more)).toEqual(bad(why));
    await nothingFor(id, photos);
    expect(photos.map((p) => files.has(p.key))).toEqual([true, false]);
    expect((await send(client, [photos[0]], more)).status).toBe(201);
  });

  it.each<[string, (second: string) => RegExp]>([
    ['when it looks for a copy', () => /^info .*\.sent\.jpg/],
    ['when it looks for the file', () => /^info .*[0-9a-f]\.jpg/],
    ['when it reads the file', () => /^read/],
    ['at the copy of the second photo', (second) => new RegExp(`^copy ${second}`)],
  ])('storage is silent %s: 503, and new uploads are sent later', async (_name, silent) => {
    const { id, client } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const more = { client_message_id: randomUUID() };
    down = silent(photos[1].key);
    expect(await send(client, photos, more)).toEqual(NO_STORAGE);
    await nothingFor(id, photos);
    down = /^link/;
    expect(await link(client)).toEqual(NO_STORAGE);
    down = null;
    expect((await send(client, [await photo(client)], more)).status).toBe(201);
    expect(await told(id)).toEqual(ONCE);
  });

  const VOICE = { url: 'https://s.test/v.m4a', duration_sec: 1, size_bytes: 1 };
  it.each<[string, (p: Photo) => unknown, Json, string]>([
    ['no photo', () => [], {}, ''],
    ['four photos', (p) => [p, p, p, p], {}, ''],
    ['a photo that is nothing', () => [null], {}, ''],
    ['no height', (p) => [{ ...p, height: undefined }], {}, ''],
    ['a width of 0', (p) => [{ ...p, width: 0 }], {}, ''],
    ['a width of 1.5', (p) => [{ ...p, width: 1.5 }], {}, ''],
    ['a height of 10001', (p) => [{ ...p, height: 10001 }], {}, ''],
    ['a size of its own', (p) => [{ ...p, size_bytes: 1 }], {}, ''],
    [
      'a voice note',
      (p) => [p],
      { voice: { ...VOICE, content_type: 'audio/mp4' } },
      'photo.not_alone',
    ],
    ['a card', (p) => [p], { card: { type: 'share' } }, 'photo.not_alone'],
    ['no message key', (p) => [p], { client_message_id: undefined }, 'idempotency_key_invalid'],
  ])('%s: 400', async (_name, photosOf, more, code) => {
    const { id, client, coach } = await newChat();
    for (const who of [client, coach]) {
      const one = await photo(who);
      const { status, body } = await send(who, photosOf(one), more);
      // A coach has no card to send, so there the field itself is refused.
      const coded = code && !(who === coach && more.card);
      expect([status, body.code]).toEqual([400, coded ? `messaging.${code}` : undefined]);
      await nothingFor(id, [one]);
    }
  });

  it('a link is good for one JPEG and 10 minutes, and its file goes when it dies', async () => {
    const { client, coach } = await newChat();
    for (const who of [client, coach]) {
      const { status, body } = await link(who);
      const key = String(body.key);
      const upload_url = `https://s.test/upload/${key}`;
      expect([status, body]).toEqual([201, { key, upload_url, expires_at: expect.any(String) }]);
      expect(key.split('/')[0]).toBe(who.id);
      const life = Date.parse(String(body.expires_at)) - Date.now();
      expect(Math.abs(life - 600_000)).toBeLessThan(30_000);
      const [row] = await ledger([key], 'image_upload');
      expect(row).toMatchObject({ reason: 'upload_expiry', completed_at: null });
      expect(row.next_attempt_at.getTime()).toBeGreaterThan(LINK_DIES * 1000);
      expect((await link(who, who.chat, 'image/png')).status).toBe(400);
    }
    const limits = Reflect.getMetadata('controllers', MessagingModule)
      .flatMap((c: { prototype: object }) =>
        Object.values(Object.getOwnPropertyDescriptors(c.prototype)),
      )
      .map((d: PropertyDescriptor) => d.value)
      .filter((v: object) =>
        `${v && Reflect.getMetadata?.('path', Object(v))}`.endsWith('photos/upload-url'),
      )
      .map((v: object) =>
        ['coach-messages', 'default'].map((b) => Reflect.getMetadata(`THROTTLER:LIMIT${b}`, v)),
      );
    expect(limits).toEqual([
      [30, undefined],
      [undefined, 30],
    ]);
  });

  it('nobody else gets a link or sends', async () => {
    const { id, client, coach } = await newChat();
    const key = await photo(client);
    const [alone, other] = [await person('student', null), await person('student', H)];
    calls = [];
    const cases: Array<[string, Person | null, string, number]> = [
      ['a foreign coach', coachOf(N, id), coach.chat, 404],
      ['a team member without this client', coachOf(S, other), coachOf(S, other).chat, 404],
      ['a client without a coach', { ...client, id: alone }, '/messages', 409],
      ['a team member on the client route', coachOf(S, id), '/messages', 404],
      ['a client on the coach route', client, coach.chat, 403],
      ['nobody signed in', null, '/messages', 401],
      ['nobody signed in, the coach route', null, coach.chat, 401],
    ];
    for (const [name, who, chat, status] of cases) {
      const answers = [await link(who, chat), await send(who, [key], {}, chat)];
      expect([name, ...answers.map((a) => a.status)]).toEqual([name, status, status]);
      if (status === 409) expect(answers[0].body.error).toBe('NO_COACH_ASSIGNED');
    }
    expect([calls, await saved(id)]).toEqual([[], 0]);
  });

  it.each(['client', 'coach'])('a block by the %s: no link, no send, no page', async (by) => {
    const { id, client, coach } = await newChat();
    await send(client, [await photo(client)]);
    const held = [await photo(client), await photo(coach)];
    const [blocker_id, blocked_id] = by === 'client' ? [id, H] : [H, id];
    await db.userBlock.create({ data: { blocker_id, blocked_id } });
    calls = [];
    for (const [i, who] of [client, coach].entries()) {
      expect(await link(who)).toEqual(refused(403, 'messaging.blocked'));
      expect([(await send(who, [held[i]])).status, await page(who)]).toEqual([403, []]);
    }
    expect([calls, await saved(id), copies(held)]).toEqual([[], 1, [false, false]]);
  });

  it('after the client changed coach, the former coach gets no page and no link', async () => {
    const { id, client, coach, team } = await newChat();
    await send(client, [await photo(client)]);
    await db.user.update({ where: { id }, data: { coach_id: N } });
    calls = [];
    for (const who of [coach, team]) {
      expect((await call(who, 'GET', who.chat)).status).toBe(404);
      expect((await link(who)).status).toBe(404);
    }
    expect([await page(coachOf(N, id)), calls]).toEqual([[], []]);
  });

  it('the words of a photo can be changed; a photo without words cannot', async () => {
    const { client, coach } = await newChat();
    const worded = await send(client, [await photo(client)], { body: 'Is this deep?' });
    const bare = await send(client, [await photo(client)]);
    const edited = await act(client, 'PATCH', worded.body.id, { body: 'Is it deep enough?' });
    expect([edited.status, edited.body.body]).toEqual([200, 'Is it deep enough?']);
    const message = 'A photo without words cannot be edited. Delete it and send a new one instead.';
    for (const body of ['New words', '']) {
      const answer = await act(client, 'PATCH', bare.body.id, { body });
      expect(answer).toEqual(refused(400, 'messaging.not_editable', { message }));
    }
    const seen = (await page(coach)).map((m) => [m.body, m.card?.snapshot.photos.length]);
    expect(seen).toEqual([
      ['Photo', 1],
      ['Is it deep enough?', 1],
    ]);
  });

  it('deleted for everyone: both files of each photo go, once, and only by its author', async () => {
    const { client, coach } = await newChat();
    const photos = [await photo(client), await photo(client)];
    const { id } = (await send(client, photos)).body;
    expect((await act(coach, 'DELETE', id)).status).toBe(403);
    expect(copies(photos)).toEqual([true, true]);
    expect((await act(client, 'DELETE', id)).status).toBe(200);
    const gone = expect.objectContaining({ id, deleted: true, body: null, card: null });
    expect([await page(client), await page(coach)]).toEqual([[gone], [gone]]);
    expect(both(photos).filter((key) => files.has(key))).toEqual([]);
    const work = await ledger(both(photos));
    expect(work.map((row) => [row.target, row.reason, !!row.completed_at])).toEqual(
      both(photos).map((key) => [key, 'author_delete', true]),
    );
    calls = [];
    expect((await act(client, 'DELETE', id)).status).toBe(200);
    expect([calls, await ledger(both(photos))]).toEqual([[], work]);
    const rows = audit.mock.calls.map(([a]) => a).filter((a) => a.targetId === id);
    expect(rows.map((a) => [a.action, a.metadata.message_kind])).toEqual([
      ['messaging.sent', 'photo'],
      ['messaging.deleted', 'photo'],
    ]);
  });

  it('storage refuses a delete, or a photo is never sent: the 10-minute job erases it', async () => {
    const { client } = await newChat();
    const [sent, unsent] = [await photo(client), await photo(client)];
    const { id } = (await send(client, [sent])).body;
    down = /^remove/;
    expect((await act(client, 'DELETE', id)).status).toBe(200);
    const open = (await ledger(both([sent]))).map((row) => [row.attempts, row.completed_at]);
    expect([open, copies([sent])]).toEqual([
      [
        [1, null],
        [1, null],
      ],
      [true],
    ]);
    down = null;
    const [voice, images] = [VoiceUploadProvider, CommunityImageStore].map(
      (s) => new s(cast(supabase)),
    );
    const job = new VoiceErasureService(cast(db), voice, cast(images));
    const later = new Date(LINK_DIES * 1000 + 600_000);
    while ((await job.retryDue(later)).completed > 0);
    expect(both([sent, unsent]).filter((key) => files.has(key))).toEqual([]);
  });

  it('no answer, log line, push, ping or audit row of all the above holds a key', () => {
    const heard = [push, ping, audit].map((m) => JSON.stringify(m.mock.calls));
    const links = /"url":"https:\/\/s\.test\/sign\/[^"]+"/g;
    const texts = [...said, ...heard].map((text) => text.replace(links, ''));
    expect(texts.filter((text) => text.startsWith('log: ')).length).toBeGreaterThan(0);
    expect(texts.filter((text) => text.includes('.jpg'))).toEqual([]);
  });
});
