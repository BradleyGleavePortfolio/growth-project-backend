/**
 * CHAT-PHOTO-BE (#203-D117 op 1): a coach and a client send each other one to three photos in their chat. The rules
 * are src/messaging/chat-photos.ts.
 *
 * The real chat routes run over real HTTP on a replayed Postgres, with the real services, scope and block rules, photo
 * store, erasure ledger, pipe and filter. Replaced: the sign-in, pushes, pings, analytics, the audit writer, and
 * storage itself. Made-up people: head coach H with team member S, coach N, and new clients per case. Runs in
 * rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import {
  type ExecutionContext,
  type INestApplication,
  Logger,
  type Type,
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
import { ClientMessagingController } from '../../src/messaging/client-messaging.controller';
import { CoachMessagingController } from '../../src/messaging/coach-messaging.controller';
import { MessagingModule } from '../../src/messaging/messaging.module';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { PrismaService } from '../../src/prisma.service';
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

interface Stored {
  bytes: number[];
  type?: string;
  size?: number;
}
interface Photo {
  key: string;
  width: number;
  height: number;
}
interface Person {
  id: string;
  role: 'coach' | 'student';
  /** Where this person's chat is: read and send here. */
  chat: string;
}
type Json = Record<string, unknown>;
type Card = { card_type: string; snapshot: { photos: Array<{ url: string | null }> } } | null;
type Message = { id: string; body: string | null; card: Card; reply_to: Json | null };

const JPEG: Stored = { bytes: jpeg(JFIF) };
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const LINK_LIFE_SEC = 7200;

/**
 * Storage, by key, and each call it got. Its answers are those of storage-js 2.108.1 as
 * src/community/voice/__tests__/voice-erasure-verification.spec.ts reads them from the real client: a StorageApiError
 * with the HTTP status and the body's code, and a StorageUnknownError when the server does not answer.
 */
const files = new Map<string, Stored>();
let calls: string[] = [];
/** Calls that get no answer. */
let down: RegExp | null = null;
/** Runs once, right before the first call it names. */
let meanwhile: { at: RegExp; run: () => Promise<unknown> } | null = null;
/** How many reads of a file wait for each other: that many sends then save at the same moment. */
let together = 0;
const waiting: Array<() => void> = [];

const NO_ANSWER = { data: null, error: { name: 'StorageUnknownError', message: 'fetch failed' } };
const refusal = (statusCode: string, message: string) => ({
  data: null,
  error: { name: 'StorageApiError', status: 400, statusCode, message },
});
const isDown = async (call: string) => {
  const now = meanwhile;
  if (now?.at.test(call)) {
    meanwhile = null;
    await now.run();
  }
  calls.push(call);
  return down?.test(call) ?? false;
};
const linkTo = (key: string, seconds = 900) => `https://s.test/sign/${key}?seconds=${seconds}`;
const bucket = {
  createSignedUploadUrl: async (key: string) => {
    if (await isDown(`link ${key}`)) return NO_ANSWER;
    const exp = Math.floor(Date.now() / 1000) + LINK_LIFE_SEC;
    const token = `h.${Buffer.from(JSON.stringify({ exp })).toString('base64url')}.s`;
    return { data: { signedUrl: `https://s.test/upload/${key}`, token }, error: null };
  },
  createSignedUrl: async (key: string, seconds: number) =>
    (await isDown(`sign ${key}`))
      ? NO_ANSWER
      : { data: { signedUrl: linkTo(key, seconds) }, error: null },
  createSignedUrls: async (keys: string[], seconds: number) =>
    (await isDown(`sign-all ${keys.join(' ')}`))
      ? NO_ANSWER
      : {
          data: keys.map((path) => ({ error: null, path, signedUrl: linkTo(path, seconds) })),
          error: null,
        },
  info: async (key: string) => {
    if (await isDown(`info ${key}`)) return NO_ANSWER;
    const file = files.get(key);
    if (!file) return refusal('404', 'Object not found');
    const { bytes, type = 'image/jpeg', size = bytes.length } = file;
    return { data: { size, contentType: type }, error: null };
  },
  copy: async (from: string, to: string) => {
    if (await isDown(`copy ${from}`)) return NO_ANSWER;
    const file = files.get(from);
    if (!file) return refusal('404', 'Object not found');
    if (files.has(to)) return refusal('409', 'The resource already exists');
    files.set(to, file);
    return { data: { path: to }, error: null };
  },
  remove: async (keys: string[]) => {
    if (await isDown(`remove ${keys.join(' ')}`)) return NO_ANSWER;
    const gone = keys.filter((key) => files.delete(key));
    return { data: gone.map((name) => ({ name })), error: null };
  },
};
const supabase = {
  getClient: () => ({
    storage: {
      from: (name: string) => (name === 'community-images' ? bucket : {}),
      getBucket: async (id: string) => ({ data: { id, name: id }, error: null }),
    },
  }),
  pingChat: jest.fn(async (_chat: { clientId: string }, _event: string) => undefined),
};
const network = global.fetch;
const readFile: typeof fetch = async (input, init) => {
  if (!String(input).startsWith('https://s.test/')) return network(input, init);
  const key = new URL(String(input)).pathname.replace('/sign/', '');
  if (await isDown(`read ${key}`)) throw new TypeError('fetch failed');
  if (together) {
    await new Promise<void>((go) => {
      waiting.push(go);
      if (waiting.length === together) waiting.splice(0).forEach((next) => next());
    });
  }
  return new Response(Uint8Array.from(files.get(key)?.bytes ?? []));
};

(DB_URL ? describe : describe.skip)('CHAT-PHOTO-BE: photos in the coach and client chat', () => {
  const db = new PrismaClient({ datasources: { db: { url: POOL_URL } } });
  const [H, S, N] = [randomUUID(), randomUUID(), randomUUID()];
  let app: INestApplication;
  let url = '';
  let audit: jest.Mock;
  let push: jest.Mock;
  /** Every answer but an upload link's own, and every log line. */
  const said: string[] = [];
  const logged: string[] = [];

  const person = async (role: 'coach' | 'student', coach_id: string | null, id = randomUUID()) => {
    await db.user.create({
      data: { id, supabase_id: id, email: `cpb-${id}`, name: 'Test', role, coach_id },
    });
    return id;
  };
  const coachOf = (id: string, client: string): Person => ({
    id,
    role: 'coach',
    chat: `/coach/clients/${client}/messages`,
  });
  /** A new client of H, with S on the client's team: one chat, three people. */
  const newChat = async () => {
    const id = await person('student', H);
    await db.subCoachAssignment.create({
      data: { head_coach_id: H, sub_coach_id: S, client_id: id },
    });
    const client: Person = { id, role: 'student', chat: '/messages' };
    return { id, client, coach: coachOf(H, id), team: coachOf(S, id) };
  };

  const call = async (who: Person | null, method: string, path: string, body?: object) => {
    const res = await fetch(`${url}${path}`, {
      method,
      headers: {
        'content-type': 'application/json',
        ...(who ? { 'x-person': who.id, 'x-role': who.role } : {}),
      },
      ...(body ? { body: JSON.stringify(body) } : {}),
    });
    const text = await res.text();
    if (!path.endsWith('upload-url')) said.push(text);
    return { status: res.status, body: cast<Json>(JSON.parse(text)) };
  };
  const link = (who: Person | null, chat = who?.chat) =>
    call(who, 'POST', `${chat}/photos/upload-url`, { mime: 'image/jpeg', size_bytes: 5 });
  /** Asks for a link and puts `file` there (null: the link is never used). */
  const photo = async (who: Person, file: Stored | null = JPEG): Promise<Photo> => {
    const key = String((await link(who)).body.key);
    if (file) files.set(key, file);
    return { key, width: 800, height: 600 };
  };
  const send = (who: Person | null, photos: unknown, more: Json = {}, chat = who?.chat) =>
    call(who, 'POST', String(chat), { photos, client_message_id: randomUUID(), ...more });
  const page = async (who: Person) =>
    cast<Message[]>((await call(who, 'GET', `${who.chat}?limit=50`)).body);
  const act = (who: Person, method: string, id: unknown, body?: object) =>
    call(who, method, `${who.chat}/${id}`, body);
  const saved = (client_id: string) => db.coachMessage.count({ where: { client_id } });
  const copies = (photos: Photo[]) => photos.map((p) => files.has(sentImageKey(p.key)));
  const ledger = (keys: string[], kind = 'image_object') =>
    db.communityVoiceErasure.findMany({
      where: { kind, target: { in: keys } },
      orderBy: { target: 'asc' },
    });
  const madeLinks = () => calls.filter((c) => c.startsWith('sign-all '));
  /** What went out about this chat, once the last push had time to leave. */
  const told = async (client: string) => {
    await new Promise((done) => setTimeout(done, 150));
    return {
      pushes: push.mock.calls.filter(([, p]) => p.threadId === client).length,
      pings: supabase.pingChat.mock.calls.filter(
        ([chat, event]) => chat.clientId === client && event === 'new-message',
      ).length,
      audits: audit.mock.calls
        .filter(([a]) => a.action === 'messaging.sent')
        .filter(([a]) => [a.actorId, a.targetUserId].includes(client))
        .map(([a]) => a.metadata),
    };
  };
  const ONCE = { pushes: 1, pings: 1, audits: [expect.anything()] };
  const refused = (status: number, code: string) => ({
    status,
    body: expect.objectContaining({ code, message: expect.stringMatching(/^[A-Z].+\.$/) }),
  });
  const PHOTO = 'messaging.photo.';
  const NO_STORAGE = refused(503, `${PHOTO}storage_unavailable`);

  beforeAll(async () => {
    process.env.VOICE_KEY_SIGNING_SECRET = 'made-up-secret-for-chat-photo-tests';
    jest.spyOn(global, 'fetch').mockImplementation(readFile);
    await person('coach', null, H);
    await person('coach', null, N);
    await person('coach', H, S);
    await db.teamSubCoachAssignment.create({ data: { head_coach_id: H, sub_coach_id: S } });
    const quiet = () =>
      new Proxy<Record<PropertyKey, unknown>>(
        {},
        { get: (t, k) => (k === 'then' ? undefined : (t[k] ??= jest.fn(async () => undefined))) },
      );
    const module = await Test.createTestingModule({
      controllers: Reflect.getMetadata('controllers', MessagingModule),
      providers: [
        ...Reflect.getMetadata('providers', MessagingModule),
        { provide: PrismaService, useValue: db },
        { provide: SupabaseService, useValue: supabase },
        MessagesSafetyService,
        SubCoachScopeService,
      ],
    })
      .useMocker(quiet)
      .overrideGuard(JwtAuthGuard)
      .useValue({
        canActivate: (ctx: ExecutionContext) => {
          const req = ctx.switchToHttp().getRequest();
          if (!req.headers['x-person']) throw new UnauthorizedException();
          req.user = { id: req.headers['x-person'], role: req.headers['x-role'] };
          return true;
        },
      })
      .compile();
    app = module.createNestApplication();
    const line = (...words: unknown[]) => void logged.push(words.map(String).join(' '));
    Logger.overrideLogger({ log: line, warn: line, error: line, debug: line, verbose: line });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    audit = cast<{ write: jest.Mock }>(module.get(AuditService)).write;
    push = cast<{ emit: jest.Mock }>(module.get(MessageReceivedEmitter)).emit;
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
    delete process.env.FEATURE_COACH_BROADCASTS;
    delete process.env.VOICE_KEY_SIGNING_SECRET;
    jest.restoreAllMocks();
    await app?.close();
    await db.$disconnect();
  });

  describe('sent and seen', () => {
    it.each<[string, 'client' | 'coach' | 'team', number, string | null, string]>([
      ['a client, one with words', 'client', 1, ' Is this deep enough? ', 'Is this deep enough?'],
      ['a client, three without', 'client', 3, null, '3 photos'],
      ['a coach, one without', 'coach', 1, null, 'Photo'],
      ['a coach, three with words', 'coach', 3, 'Like this', 'Like this'],
      ['a team member, two without', 'team', 2, null, '2 photos'],
    ])('%s: all three people of the chat see them', async (_name, side, n, words, body) => {
      const chat = await newChat();
      const photos = [];
      for (let i = 0; i < n; i += 1) photos.push(await photo(chat[side]));
      const sent = await send(chat[side], photos, words ? { body: words } : {});
      const card = {
        card_type: 'photo',
        ref_id: null,
        snapshot: {
          photos: photos.map((p) => ({
            url: linkTo(sentImageKey(p.key)),
            width: 800,
            height: 600,
          })),
          expires_at: expect.any(String),
          words: words !== null,
        },
      };
      expect(sent).toMatchObject({ status: 201, body: { body, sender_id: chat[side].id } });
      for (const reader of [chat.client, chat.coach, chat.team]) {
        const [message, ...older] = await page(reader);
        expect([message.id, message.body, older]).toEqual([sent.body.id, body, []]);
        expect(message.card).toEqual(card);
      }
      expect(sent.body.card).toEqual(card);
      const { expires_at } = cast<{ card: { snapshot: { expires_at: string } } }>(sent.body).card
        .snapshot;
      expect(Math.abs(Date.parse(expires_at) - Date.now() - 900_000)).toBeLessThan(30_000);
      const stored = await db.coachMessageCard.findUnique({
        where: { message_id: String(sent.body.id) },
      });
      expect(stored).toMatchObject({ card_type: 'photo', ref_id: null });
      expect(stored?.snapshot).toEqual({
        photos: photos.map((p) => ({
          key: sentImageKey(p.key),
          width: 800,
          height: 600,
          size_bytes: JPEG.bytes.length,
        })),
        words: words !== null,
      });
      expect(await told(chat.id)).toEqual({
        ...ONCE,
        audits: [
          {
            message_kind: 'photo',
            photo_count: n,
            body_length: words ? body.length : 0,
            voice_duration_sec: null,
          },
        ],
      });
    });

    it('a photo as a reply, then quoted, pinned and in both inboxes: its line of words', async () => {
      const { id, client, coach } = await newChat();
      const first = await call(coach, 'POST', coach.chat, { body: 'Show me the plate' });
      const sent = await send(client, [await photo(client)], { reply_to_id: first.body.id });
      await call(coach, 'POST', coach.chat, { body: 'Good', reply_to_id: sent.body.id });
      const [answer, message] = await page(coach);
      expect(message.reply_to).toMatchObject({ id: first.body.id, preview: 'Show me the plate' });
      expect(answer.reply_to).toMatchObject({ id: sent.body.id, kind: 'text', preview: 'Photo' });
      expect((await act(coach, 'POST', `${sent.body.id}/pin`)).status).toBe(201);
      const pins = (await call(client, 'GET', '/messages/pins')).body.items;
      expect(pins).toEqual([expect.objectContaining({ id: sent.body.id, body: 'Photo' })]);
      await send(client, [await photo(client), await photo(client)]);
      for (const [who, path] of [
        [coach, '/coach/messages/inbox?limit=100'],
        [client, '/messages/inbox'],
      ] as const) {
        const rows = cast<Json[]>((await call(who, 'GET', path)).body.items);
        expect(rows.find((r) => r.client_id === id)?.last_message).toMatchObject({
          kind: 'text',
          preview: '2 photos',
        });
      }
    });

    it('a page of 50 photo messages asks storage once, a page of words not at all', async () => {
      process.env.FEATURE_COACH_BROADCASTS = 'true';
      const { id, client, coach } = await newChat();
      await call(client, 'POST', '/messages', { body: 'Words' });
      expect((await page(coach)).length).toBe(1);
      expect(madeLinks()).toEqual([]);
      const rows = Array.from({ length: 50 }, () => ({ id: randomUUID(), sender_id: id }));
      const chat = { coach_id: H, client_id: id, body: 'Photo' };
      await db.coachMessage.createMany({ data: rows.map((r) => ({ ...r, ...chat })) });
      const size = { width: 1, height: 1, size_bytes: 1 };
      await db.coachMessageCard.createMany({
        data: rows.map((r) => ({
          message_id: r.id,
          card_type: 'photo',
          snapshot: {
            photos: [{ key: sentImageKey(mintImageKey(id, randomUUID())), ...size }],
            words: false,
          },
        })),
      });
      const urls = (await page(coach)).map((m) => m.card?.snapshot.photos[0].url);
      expect([urls.length, urls.every(Boolean), madeLinks().length]).toEqual([50, true, 1]);
      // Storage does not sign: the photos keep their place, without a link.
      down = /^sign-all/;
      expect((await page(coach))[0].card?.snapshot.photos).toEqual([
        { url: null, width: 1, height: 1 },
      ]);
    });

    it('a damaged card, or a key outside its sender folder, shows no card and keeps the words', async () => {
      const { id, client } = await newChat();
      const own = sentImageKey(mintImageKey(id, randomUUID()));
      const good = { key: own, width: 1, height: 1, size_bytes: 1 };
      const damaged: unknown[] = [
        {},
        { photos: [], words: true },
        { photos: [good] },
        { photos: [good, good, good, good], words: true },
        { photos: [{ ...good, width: 'wide' }], words: true },
        { photos: [{ ...good, key: sentImageKey(mintImageKey(H, randomUUID())) }], words: true },
        { photos: [good, { ...good, key: mintImageKey(id, randomUUID()) }], words: true },
        { photos: [{ ...good, key: `${id}/../${own}` }], words: true },
      ];
      for (const snapshot of [...damaged, { photos: [good], words: true }]) {
        await db.coachMessage.create({
          data: {
            coach_id: H,
            client_id: id,
            sender_id: id,
            body: 'Kept',
            card: { create: { card_type: 'photo', snapshot: cast<object>(snapshot) } },
          },
        });
      }
      const [newest, ...rest] = await page(client);
      expect(newest.card?.snapshot.photos).toEqual([{ url: linkTo(own), width: 1, height: 1 }]);
      expect(rest.map((m) => [m.body, m.card])).toEqual(damaged.map(() => ['Kept', null]));
      expect(madeLinks()).toEqual([`sign-all ${own}`]);
    });
  });

  describe('sent once', () => {
    it('the same send again, also with new uploads, answers the first message', async () => {
      const { id, client, coach } = await newChat();
      for (const who of [client, coach]) {
        const client_message_id = randomUUID();
        const photos = [await photo(who)];
        const first = await send(who, photos, { client_message_id });
        const again = await send(who, photos, { client_message_id });
        const anew = [await photo(who)];
        const uploaded = await send(who, anew, { client_message_id });
        for (const answer of [again, uploaded]) {
          expect([answer.status, answer.body.id]).toEqual([201, first.body.id]);
          expect(cast<Message>(answer.body).card?.snapshot.photos).toEqual(
            cast<Message>(first.body).card?.snapshot.photos,
          );
        }
        expect([...copies(photos), ...copies(anew)]).toEqual([true, false]);
      }
      const audits = [expect.anything(), expect.anything()];
      expect(await told(id)).toEqual({ pushes: 2, pings: 2, audits });
    });

    it('twice at the same moment: one message, one push, one copy', async () => {
      const { id, client } = await newChat();
      const photos = [await photo(client)];
      const client_message_id = randomUUID();
      together = 2;
      const both = await Promise.all([1, 2].map(() => send(client, photos, { client_message_id })));
      expect(both.map((r) => r.status)).toEqual([201, 201]);
      expect(both[0].body.id).toBe(both[1].body.id);
      expect([await saved(id), copies(photos)]).toEqual([1, [true]]);
      expect(await ledger([sentImageKey(photos[0].key)])).toEqual([]);
      expect(await told(id)).toEqual(ONCE);
    });

    it('one upload in two messages at the same moment: one is sent and keeps its photo', async () => {
      const { id, client, coach } = await newChat();
      const photos = [await photo(client)];
      together = 2;
      const both = await Promise.all([send(client, photos), send(client, photos)]);
      const [won, lost] = both.sort((a, b) => a.status - b.status);
      expect([won.status, await saved(id), copies(photos)]).toEqual([201, 1, [true]]);
      expect(lost).toEqual(refused(422, `${PHOTO}key_used`));
      expect((await page(coach))[0].id).toBe(won.body.id);
      expect(await ledger([sentImageKey(photos[0].key)])).toEqual([]);
    });

    it('a send that finds its photo used by its own earlier try answers that message', async () => {
      const { id, client } = await newChat();
      const photos = [await photo(client)];
      const more = { client_message_id: randomUUID() };
      let first: Json = {};
      meanwhile = {
        at: /^info .*\.sent\.jpg/,
        run: async () => (first = (await send(client, photos, more)).body),
      };
      const second = await send(client, photos, more);
      expect([second.status, second.body.id]).toEqual([201, first.id]);
      expect([await saved(id), await told(id)]).toEqual([1, ONCE]);
    });

    /** `$transaction` once, with what happens around its end. */
    const onceTheRowIsWritten = (end: (run: () => Promise<unknown>) => Promise<unknown>) => {
      const client = cast<{ $transaction: (run: unknown, o: object) => Promise<unknown> }>(db);
      const real = client.$transaction.bind(db);
      jest
        .spyOn(client, '$transaction')
        .mockImplementationOnce((run, o) => end(() => real(run, o)));
    };

    it('the row was saved but its answer was lost: the message stands with its photo', async () => {
      const { id, client } = await newChat();
      const photos = [await photo(client)];
      onceTheRowIsWritten(async (run) => {
        await run();
        throw new Error('connection closed');
      });
      expect((await send(client, photos)).status).toBe(201);
      expect([await saved(id), copies(photos), await told(id)]).toEqual([1, [true], ONCE]);
    });
  });

  describe('refused: nothing is saved, nothing is told', () => {
    const nothing = async (chat: string, photos: Photo[]) => {
      expect([await saved(chat), copies(photos)]).toEqual([0, photos.map(() => false)]);
      expect(await told(chat)).toEqual({ pushes: 0, pings: 0, audits: [] });
    };

    it.each<[string, (chat: Awaited<ReturnType<typeof newChat>>) => Promise<string[]>]>([
      ['a key of a meal', async ({ id }) => [mintMealImageKey(id)]],
      ['a key of a space', async ({ id }) => [mintImageKey(id, randomUUID())]],
      ['a key of the other person', async ({ coach }) => [(await photo(coach)).key]],
      [
        'a changed key',
        async ({ client }) => [
          (await photo(client)).key.replace(/.(?=\.jpg)/, (c) => (c === '0' ? '1' : '0')),
        ],
      ],
      ['the key of a copy', async ({ client }) => [sentImageKey((await photo(client)).key)]],
      [
        'a key of 11 minutes ago',
        async ({ client }) => {
          const now = Date.now();
          const clock = jest.spyOn(Date, 'now').mockImplementation(() => now - 11 * 60_000);
          const { key } = await photo(client).finally(() => clock.mockRestore());
          return [key];
        },
      ],
      [
        'one key twice in one send',
        async ({ client }) => {
          const { key } = await photo(client);
          return [key, key];
        },
      ],
    ])('%s is not good here', async (_name, keysOf) => {
      const chat = await newChat();
      const good = await photo(chat.client);
      const photos = (await keysOf(chat)).map((key) => ({ ...good, key }));
      for (const { key } of photos) files.set(key, JPEG);
      const held = new Map(files);
      expect(await send(chat.client, [good, ...photos])).toEqual(
        refused(422, `${PHOTO}key_invalid`),
      );
      await nothing(chat.id, [good]);
      expect(files).toEqual(held);
      // Nor the other way round: a chat's key is no key of a meal or of a space.
      const space = good.key.split('/')[1].slice(0, 36);
      expect([
        isAttachableMealKey(good.key, chat.id),
        isPublishableImageKey(good.key, chat.id, space),
      ]).toEqual([false, false]);
    });

    it.each<[string, (key: string) => Promise<unknown>]>([
      ['an open erasure of its copy', (key) => erasure(sentImageKey(key))],
      ['an open erasure of the upload', (key) => erasure(key)],
      [
        'a finished erasure',
        async (key) => {
          await erasure(sentImageKey(key));
          await db.communityVoiceErasure.updateMany({
            where: { target: sentImageKey(key) },
            data: { completed_at: new Date() },
          });
        },
      ],
      ['a copy that is there already', async (key) => files.set(sentImageKey(key), JPEG)],
    ])('%s: the photo counts as used, before its file is read', async (_name, use) => {
      const { id, client } = await newChat();
      const photos = [await photo(client)];
      await use(photos[0].key);
      const held = new Map(files);
      expect(await send(client, photos)).toEqual(refused(422, `${PHOTO}key_used`));
      expect([await saved(id), files]).toEqual([0, held]);
      expect(calls.filter((c) => /^(read|sign|remove)/.test(c))).toEqual([]);
    });
    const erasure = (target: string) =>
      recordVoiceErasures(db, [{ kind: 'image_object', target }], 'author_delete');

    it('a photo that was sent, and one whose message was deleted, cannot be sent again', async () => {
      const { client } = await newChat();
      const photos = [await photo(client)];
      const first = await send(client, photos);
      expect(await send(client, photos)).toEqual(refused(422, `${PHOTO}key_used`));
      expect(copies(photos)).toEqual([true]);
      await act(client, 'DELETE', first.body.id);
      files.set(photos[0].key, JPEG);
      expect(await send(client, photos)).toEqual(refused(422, `${PHOTO}key_used`));
    });

    it.each<[string, Stored | null, string]>([
      ['a PNG named JPEG', { bytes: PNG }, 'not_jpeg'],
      ['a PNG', { bytes: PNG, type: 'image/png' }, 'not_jpeg'],
      ['a photo with a location', { bytes: LOCATED['GPS in EXIF, big endian'] }, 'has_location'],
      ['10 MB and one byte', { ...JPEG, size: 10 * 1024 * 1024 + 1 }, 'too_large'],
      ['a link never used', null, 'missing'],
    ])('%s as the second photo: it goes, the first can be sent again', async (_n, file, code) => {
      const { id, client } = await newChat();
      const photos = [await photo(client), await photo(client, file)];
      const more = { client_message_id: randomUUID() };
      expect(await send(client, photos, more)).toEqual({
        status: 422,
        body: expect.objectContaining({ error: 'invalid_image', code: `${PHOTO}${code}` }),
      });
      await nothing(id, photos);
      expect(photos.map((p) => files.has(p.key))).toEqual([true, false]);
      expect((await send(client, [photos[0]], more)).status).toBe(201);
    });

    it.each<[string, (photos: Photo[]) => RegExp]>([
      ['when it looks for a copy', () => /^info .*\.sent\.jpg/],
      ['when it looks for the file', () => /^info .*[0-9a-f]\.jpg/],
      ['when it reads the file', () => /^read/],
      ['at the copy of the second photo', ([, second]) => new RegExp(`^copy ${second.key}`)],
    ])('storage is silent %s: 503, and the send works later', async (_name, silent) => {
      const { id, client } = await newChat();
      const photos = [await photo(client), await photo(client)];
      const more = { client_message_id: randomUUID() };
      down = silent(photos);
      expect(await send(client, photos, more)).toEqual(NO_STORAGE);
      await nothing(id, photos);
      down = null;
      const anew = [await photo(client), await photo(client)];
      expect((await send(client, anew, more)).status).toBe(201);
      expect(await told(id)).toEqual(ONCE);
    });

    it('storage is silent at the link: 503, and no link', async () => {
      const { client, coach } = await newChat();
      down = /^link/;
      for (const who of [client, coach]) expect(await link(who)).toEqual(NO_STORAGE);
    });

    it.each<[string, (p: Photo) => unknown, Json, string | undefined]>([
      ['no photo', () => [], {}, undefined],
      ['four photos', (p) => [p, p, p, p], {}, undefined],
      ['a photo that is nothing', () => [null], {}, undefined],
      ['no height', (p) => [{ ...p, height: undefined }], {}, undefined],
      ['a width of 0', (p) => [{ ...p, width: 0 }], {}, undefined],
      ['a width of 1.5', (p) => [{ ...p, width: 1.5 }], {}, undefined],
      ['a width of 10001', (p) => [{ ...p, width: 10001 }], {}, undefined],
      ['a size of its own', (p) => [{ ...p, size_bytes: 1 }], {}, undefined],
      [
        'a voice note beside it',
        (p) => [p],
        {
          voice: {
            url: 'https://s.test/v.m4a',
            duration_sec: 1,
            size_bytes: 1,
            content_type: 'audio/mp4',
          },
        },
        `${PHOTO}not_alone`,
      ],
      ['a card beside it', (p) => [p], { card: { type: 'share' } }, `${PHOTO}not_alone`],
      [
        'no client_message_id',
        (p) => [p],
        { client_message_id: undefined },
        'messaging.idempotency_key_invalid',
      ],
    ])('%s: 400', async (_name, photosOf, more, code) => {
      const { id, client, coach } = await newChat();
      for (const who of [client, coach]) {
        const one = await photo(who);
        const answer = await send(who, photosOf(one), more);
        expect(answer.status).toBe(400);
        // A coach has no card to send, so the field itself is refused there.
        if (code && !(who === coach && more.card)) expect(answer.body.code).toBe(code);
        await nothing(id, [one]);
      }
    });
  });

  describe('who may', () => {
    it('a link is good for one photo of 10 minutes, and its file goes when the link dies', async () => {
      const { client, coach } = await newChat();
      for (const who of [client, coach]) {
        const { status, body } = await link(who);
        const key = String(body.key);
        expect([status, Object.keys(body).sort()]).toEqual([
          201,
          ['expires_at', 'key', 'upload_url'],
        ]);
        expect([key.split('/')[0], body.upload_url]).toEqual([
          who.id,
          `https://s.test/upload/${key}`,
        ]);
        const life = Date.parse(String(body.expires_at)) - Date.now();
        expect(Math.abs(life - 600_000)).toBeLessThan(30_000);
        const [row] = await ledger([key], 'image_upload');
        expect(row).toMatchObject({ reason: 'upload_expiry', completed_at: null });
        expect(row.next_attempt_at.getTime()).toBeGreaterThan(Date.now() + LINK_LIFE_SEC * 1000);
      }
      const chat = `${client.chat}/photos/upload-url`;
      expect((await call(client, 'POST', chat, { mime: 'image/png', size_bytes: 5 })).status).toBe(
        400,
      );
      const limit = (of: Type, bucketName: string) =>
        Object.values(Object.getOwnPropertyDescriptors(of.prototype))
          .map(({ value }) => value)
          .filter((v) => typeof v === 'function')
          .filter((v) => String(Reflect.getMetadata('path', v)).endsWith('photos/upload-url'))
          .map((v) => Reflect.getMetadata(`THROTTLER:LIMIT${bucketName}`, v));
      expect(limit(ClientMessagingController, 'default')).toEqual([30]);
      expect(limit(CoachMessagingController, 'coach-messages')).toEqual([30]);
    });

    it('nobody else gets a link or sends: a foreign coach, no team place, no coach, no login', async () => {
      const { id, client } = await newChat();
      const key = await photo(client);
      const [alone, other] = [await person('student', null), await person('student', H)];
      calls = [];
      const cases: Array<[Person | null, string, number]> = [
        [coachOf(N, id), coachOf(N, id).chat, 404],
        [coachOf(S, other), coachOf(S, other).chat, 404],
        [{ ...client, id: alone }, '/messages', 409],
        [coachOf(S, id), '/messages', 404],
        [client, coachOf(H, id).chat, 403],
        [null, '/messages', 401],
        [null, coachOf(H, id).chat, 401],
      ];
      for (const [who, chat, status] of cases) {
        expect((await link(who, chat)).status).toBe(status);
        expect((await send(who, [key], {}, chat)).status).toBe(status);
      }
      expect((await link({ ...client, id: alone }, '/messages')).body.error).toBe(
        'NO_COACH_ASSIGNED',
      );
      expect([calls, await saved(id)]).toEqual([[], 0]);
    });

    it.each(['the client', 'the coach'])('a block by %s: no link, no send, no page', async (by) => {
      const { id, client, coach } = await newChat();
      await send(client, [await photo(client)]);
      const held = [await photo(client), await photo(coach)];
      const [blocker_id, blocked_id] = by === 'the client' ? [id, H] : [H, id];
      await db.userBlock.create({ data: { blocker_id, blocked_id } });
      calls = [];
      for (const [i, who] of [client, coach].entries()) {
        expect(await link(who)).toEqual(refused(403, 'messaging.blocked'));
        expect((await send(who, [held[i]])).status).toBe(403);
        expect(await page(who)).toEqual([]);
      }
      expect([calls, await saved(id), copies(held)]).toEqual([[], 1, [false, false]]);
      const work = await ledger(
        held.map((p) => p.key),
        'image_upload',
      );
      expect(work.map((row) => row.completed_at)).toEqual([null, null]);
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
  });

  describe('changed and deleted', () => {
    const uploads = (photos: Photo[]) => photos.flatMap((p) => [p.key, sentImageKey(p.key)]).sort();

    it('the words of a photo can be changed; a photo without words cannot', async () => {
      const { client, coach } = await newChat();
      const [worded, bare] = [
        await send(client, [await photo(client)], { body: 'Is this deep?' }),
        await send(client, [await photo(client)]),
      ];
      const edited = await act(client, 'PATCH', worded.body.id, { body: 'Is this deep enough?' });
      expect([edited.status, edited.body.body]).toEqual([200, 'Is this deep enough?']);
      for (const body of ['New words', '']) {
        expect(await act(client, 'PATCH', bare.body.id, { body })).toMatchObject({
          status: 400,
          body: {
            code: 'messaging.not_editable',
            message:
              'A photo without words cannot be edited. Delete it and send a new one instead.',
          },
        });
      }
      const seen = (await page(coach)).map((m) => [m.body, m.card?.snapshot.photos.length]);
      expect(seen).toEqual([
        ['Photo', 1],
        ['Is this deep enough?', 1],
      ]);
    });

    it('deleted for everyone: both files of each photo go, once, and only by its author', async () => {
      const { client, coach } = await newChat();
      const photos = [await photo(client), await photo(client)];
      const { body } = await send(client, photos);
      expect((await act(coach, 'DELETE', body.id)).status).toBe(403);
      expect(copies(photos)).toEqual([true, true]);
      expect((await act(client, 'DELETE', body.id)).status).toBe(200);
      for (const who of [client, coach]) {
        expect(await page(who)).toEqual([
          expect.objectContaining({ id: body.id, deleted: true, body: null, card: null }),
        ]);
      }
      expect(uploads(photos).filter((key) => files.has(key))).toEqual([]);
      const work = await ledger(uploads(photos));
      expect(work.map((row) => [row.target, row.reason, row.completed_at !== null])).toEqual(
        uploads(photos).map((key) => [key, 'author_delete', true]),
      );
      calls = [];
      expect((await act(client, 'DELETE', body.id)).status).toBe(200);
      expect([calls, await ledger(uploads(photos))]).toEqual([[], work]);
      const audits = audit.mock.calls.filter(([a]) => a.action === 'messaging.deleted');
      expect(
        audits.filter(([a]) => a.targetId === body.id).map(([a]) => a.metadata.message_kind),
      ).toEqual(['photo']);
    });

    it('storage refuses the delete, or a photo is never sent: the 10-minute job erases it', async () => {
      const { client } = await newChat();
      const [sent, unsent] = [await photo(client), await photo(client)];
      const { body } = await send(client, [sent]);
      down = /^remove/;
      expect((await act(client, 'DELETE', body.id)).status).toBe(200);
      const open = await ledger(uploads([sent]));
      expect(open.map((row) => [row.attempts, row.completed_at])).toEqual([
        [1, null],
        [1, null],
      ]);
      down = null;
      const stores = [
        new VoiceUploadProvider(cast(supabase)),
        new CommunityImageStore(cast(supabase)),
      ];
      const job = new VoiceErasureService(cast(db), stores[0], cast(stores[1]));
      const later = new Date(Date.now() + 3 * 3600_000);
      while ((await job.retryDue(later)).completed > 0);
      expect(uploads([sent, unsent]).filter((key) => files.has(key))).toEqual([]);
    });
  });

  it('no answer, log line, push, ping or audit row of all the above holds a key', () => {
    const links = /"url":"https:\/\/s\.test\/sign\/[^"]+"/g;
    const heard = [push, supabase.pingChat, audit].map((m) => JSON.stringify(m.mock.calls));
    expect(said.length).toBeGreaterThan(100);
    expect(logged.length).toBeGreaterThan(0);
    expect(
      [...said, ...logged, ...heard].filter((text) => text.replace(links, '').includes('.jpg')),
    ).toEqual([]);
  });
});
