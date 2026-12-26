/**
 * CHAT-PHOTO-BE: the world of the photo suites of the coach and client chat (test/rls/chat-photo*-rls.spec.ts).
 *
 * The real MessagingModule runs over real HTTP on a replayed Postgres, with the real services, scope and block rules,
 * photo store, erasure ledger, pipe and filter; only the sign-in, pushes, pings, the audit writer and storage are
 * replaced. Made-up people: head coach H with team member S, coach N, new clients per case.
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
import { sentImageKey } from '../../src/community/images/community-image-store';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import type { ChatPhotoInput } from '../../src/messaging/chat-photos';
import { MessagingModule } from '../../src/messaging/messaging.module';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { PrismaService } from '../../src/prisma.service';
import { TimeOffersService } from '../../src/scheduling/time-offer';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { JFIF, jpeg } from '../community/images/jpeg-fixtures';
import { cast } from '../engagement/_fake-db';

jest.mock('jose', () => ({ createRemoteJWKSet: jest.fn(), jwtVerify: jest.fn(), errors: {} }));

export type Json = Record<string, unknown>;
export type Stored = { bytes: number[]; type?: string; size?: number };
export type Person = { id: string; role: 'coach' | 'student'; chat: string };

export const JPEG: Stored = { bytes: jpeg(JFIF) };
export const LINK_DIES = Math.floor(Date.now() / 1000) + 7200;
const LINK_TOKEN = `h.${Buffer.from(JSON.stringify({ exp: LINK_DIES })).toString('base64url')}.s`;
export const linkTo = (key: string, seconds = 900) =>
  `https://s.test/sign/${key}?seconds=${seconds}`;

export const files = new Map<string, Stored>();
const working = () => ({
  /** Each call storage got. */
  calls: [] as string[],
  /** These calls get no answer. */
  down: null as RegExp | null,
  /** Runs once, right before the first call it names. */
  meanwhile: null as { at: RegExp; run: () => Promise<unknown> } | null,
  /** So many reads of a file wait for each other: their sends then save at the same moment. */
  together: 0,
  /** Each call takes up to so many milliseconds. */
  slow: 0,
});
export const storage = working();
const waiting: Array<() => void> = [];
export const pause = (ms: number) => new Promise<void>((go) => setTimeout(go, ms));

/**
 * The answers of storage-js 2.108.1, as src/community/voice/__tests__/voice-erasure-verification.spec.ts reads them
 * from the real client: StorageApiError (HTTP status, the body's code) or, without an answer, StorageUnknownError.
 */
const ask = async (call: string, answer: () => unknown) => {
  if (storage.slow) await pause(Math.random() * storage.slow);
  const { meanwhile } = storage;
  if (meanwhile?.at.test(call)) {
    storage.meanwhile = null;
    await meanwhile.run();
  }
  storage.calls.push(call);
  const silent = Object.assign(new Error('fetch failed'), { name: 'StorageUnknownError' });
  if (storage.down?.test(call)) return { data: null, error: silent };
  try {
    return { data: answer(), error: null };
  } catch (error) {
    return { data: null, error };
  }
};
const refuse = (statusCode: string, message: string) => {
  throw Object.assign(new Error(message), { name: 'StorageApiError', status: 400, statusCode });
};
const fileAt = (key: string) => files.get(key) ?? refuse('404', 'Object not found');
export const bucket = {
  createSignedUploadUrl: (key: string) =>
    ask(`link ${key}`, () => ({ signedUrl: `https://s.test/upload/${key}`, token: LINK_TOKEN })),
  createSignedUrl: (key: string, life: number) =>
    ask(`sign ${key}`, () => ({ signedUrl: linkTo(key, life) })),
  createSignedUrls: (keys: string[], life: number) =>
    ask(`sign-all ${keys.join(' ')}`, () =>
      keys.map((path) =>
        files.has(path)
          ? { error: null, path, signedUrl: linkTo(path, life) }
          : { error: 'Either the object does not exist', path, signedUrl: null },
      ),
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
export const ping = jest.fn(async (_chat: { clientId: string }, _event: string) => undefined);
export const push = jest.fn(async (_to: string, _about: { threadId: string }) => undefined);
export const audit = jest.fn(
  async (_row: Record<string, string> & { metadata: Json }) => undefined,
);
export const supabase = {
  getClient: () => ({ storage: { from: () => bucket, getBucket } }),
  pingChat: ping,
};
const network = global.fetch;
const fetchOrRead: typeof fetch = async (input, init) => {
  if (!String(input).startsWith('https://s.test/')) return network(input, init);
  const key = new URL(String(input)).pathname.replace('/sign/', '');
  const { error } = await ask(`read ${key}`, () => null);
  if (error) throw error;
  if (storage.together) {
    await new Promise<void>((go) => {
      if (waiting.push(go) === storage.together) waiting.splice(0).forEach((next) => next());
    });
  }
  return new Response(Uint8Array.from(files.get(key)?.bytes ?? []));
};

export const copies = (photos: ChatPhotoInput[]) =>
  photos.map((p) => files.has(sentImageKey(p.key)));
export const both = (photos: ChatPhotoInput[]) =>
  photos.flatMap((p) => [p.key, sentImageKey(p.key)]).sort();
export const refused = (status: number, code: string, more: Json = {}) => ({
  status,
  body: expect.objectContaining({ code, message: expect.stringMatching(/^[A-Z].+\.$/), ...more }),
});
export const bad = (why: string) =>
  refused(422, `messaging.photo.${why}`, { error: 'invalid_image' });
export const NO_STORAGE = refused(503, 'messaging.photo.storage_unavailable', {
  error: 'unavailable',
});

/** Starts the server for the suite that calls it with its database (liveTestDatabaseUrl), and stops it after. */
export function chatPhotoWorld(databaseUrl: string) {
  // Two sends at the same moment need a connection each; the runner's URL allows one.
  const url = databaseUrl.replace(/connection_limit=\d+/, 'connection_limit=6');
  const db = new PrismaClient({ datasources: { db: { url } } });
  const [H, S, N] = [randomUUID(), randomUUID(), randomUUID()];
  /** Every answer (but an upload link's, which holds its new key) and every log line. */
  const said: string[] = [];
  const server: { app?: INestApplication; url: string } = { url: '' };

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
    const init = { method, headers, body: JSON.stringify(body) };
    const res = await fetch(`${server.url}${path}`, init);
    const text = await res.text();
    if (!path.endsWith('upload-url')) said.push(text);
    return { status: res.status, body: cast<Json>(JSON.parse(text)) };
  };
  const link = (who: Person | null, chat = who?.chat, mime = 'image/jpeg') =>
    call(who, 'POST', `${chat}/photos/upload-url`, { mime, size_bytes: 5 });
  /** Asks for a link and puts a photo there. */
  const photo = async (who: Person): Promise<ChatPhotoInput> => {
    const key = String((await link(who)).body.key);
    files.set(key, JPEG);
    return { key, width: 800, height: 600 };
  };
  const ledger = (keys: string[], kind = 'image_object') => {
    const where = { kind, target: { in: keys } };
    return db.communityVoiceErasure.findMany({ where, orderBy: { target: 'asc' } });
  };
  /** Resolves once so many statements wait for rows that another transaction holds. */
  const held = async (waiters = 1) => {
    for (let n = 0; n < waiters; await pause(20)) {
      [{ n }] = await db.$queryRaw<Array<{ n: number }>>`
        SELECT count(*)::int AS "n" FROM pg_stat_activity
         WHERE "wait_event_type" = 'Lock' AND "datname" = current_database()`;
    }
  };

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
    const app = (server.app = module.createNestApplication());
    const line = (...words: unknown[]) => void said.push(`log: ${words.join(' ')}`);
    Logger.overrideLogger({ log: line, warn: line, error: line, debug: line, verbose: line });
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    server.url = await app.getUrl();
  }, 60_000);
  beforeEach(() => {
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
    Object.assign(storage, working());
  });
  afterAll(async () => {
    delete process.env.FEATURE_MESSAGING_CORE_V2;
    delete process.env.VOICE_KEY_SIGNING_SECRET;
    jest.restoreAllMocks();
    await server.app?.close();
    await db.$disconnect();
  });
  return { db, H, S, N, said, server, person, coachOf, newChat, call, link, photo, ledger, held };
}
