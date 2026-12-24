/**
 * SESSIONS-ROW-BE (#203-E205, #203-E207): sessions know that they belong to one
 * row that repeats. The real controller behind its two real guards, with the
 * body check and the error answers of src/main.ts, the real SchedulingService,
 * the real BookingEmitter and the lock-screen words, over the in-memory Prisma
 * double. The number in a name is the point of the order it holds. What only a
 * database can show is in test/rls/session-series-rls.spec.ts.
 */
import 'reflect-metadata';
import type { AddressInfo } from 'node:net';
import { type INestApplication, RequestMethod, ValidationPipe } from '@nestjs/common';
import { METHOD_METADATA, PATH_METADATA } from '@nestjs/common/constants';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { AuditService, AuditWriteInput } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import type { JwksVerifierService } from '../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { BookingEmitter } from '../src/notifications/emitters/booking.emitter';
import type {
  CreateNotificationInput,
  NotificationsService,
} from '../src/notifications/notifications.service';
import type { PrismaService } from '../src/prisma.service';
import type { PtmService } from '../src/ptm/ptm.service';
import { GoogleCalendarAdapter } from '../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../src/scheduling/providers/zoom-video.adapter';
import { SchedulingController } from '../src/scheduling/scheduling.controller';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { fakeOf } from './ai-egress/ai-egress.fakes';
import {
  QUEUED,
  recordPush,
  type RecordedPush,
  type SendPushInput,
} from './utils/booking-push-fake';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';

type Row = Record<string, unknown>;
type Reply = { status: number; body: Row };

// Friday, January 1, 2027, 10:00 in Los Angeles.
const NOW = new Date('2027-01-01T18:00:00.000Z');
const MINUTE = 60_000;
const SAM = '10000000-0000-4000-8000-000000000003';
const STRENGTH = '10000000-0000-4000-8000-000000000001';
const CALL = '10000000-0000-4000-8000-000000000002';
/** What the mark of a row holds in these tests: no answer may say it. */
const ROW = 'first-session-of-the-row';
/** 9:00 in Los Angeles, `days` after Monday, January 4 (winter time until March 14). */
const nine = (days: number) => new Date(Date.UTC(2027, 0, 4 + days, days < 69 ? 17 : 16));
const iso = (d: Date) => d.toISOString();
const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * MINUTE);

let db: SchedulingFakeDb;
let prisma: PrismaService;
let audits: AuditWriteInput[];
let inbox: CreateNotificationInput[];
let pushes: RecordedPush[];
let taken: string[];
let app: INestApplication;
let base: string;

/** A session of Sam with Jordan, one hour of strength, confirmed, unless `more` says so. */
const add = (id: string, start: Date, more: Row = {}) =>
  db.addSession({
    id,
    coach_id: SAM,
    client_id: 'jordan',
    session_type_id: STRENGTH,
    status: 'scheduled',
    title: 'Strength',
    start_at: start,
    end_at: plus(start, 60),
    ...more,
  });

beforeEach(async () => {
  jest.useFakeTimers({
    now: NOW,
    doNotFake: [
      'nextTick',
      'setImmediate',
      'queueMicrotask',
      'setTimeout',
      'clearTimeout',
      'setInterval',
      'clearInterval',
    ],
  });
  [audits, inbox, pushes, taken] = [[], [], [], []];
  db = new SchedulingFakeDb();
  prisma = asPrisma(db);
  db.addUser({ id: SAM, name: 'Sam', role: 'coach' });
  db.addUser({ id: 'lee', name: 'Lee', role: 'coach' });
  db.addUser({ id: 'olly', name: 'Olly', role: 'owner' });
  db.addUser({ id: 'jordan', name: 'Jordan', role: 'student', coach_id: SAM });
  db.addUser({ id: 'kit', name: 'Kit', role: 'student', coach_id: SAM });
  const kind = { coach_id: SAM, duration_minutes: 60 };
  db.addSessionType({ ...kind, id: STRENGTH, name: 'Strength' });
  db.addSessionType({ ...kind, id: CALL, name: 'Call', auto_approve: true });
  for (const day of [0, 1, 2, 3, 4, 5, 6]) db.addWindow(SAM, day, 6 * 60, 22 * 60);

  const signIn = fakeOf<PrismaService>({
    user: {
      findUnique: async (args: { where: { supabase_id: string } }) =>
        db.users.find((u) => String(u.name).toLowerCase() === args.where.supabase_id) ?? null,
    },
    userProfile: { findUnique: async () => ({ date_of_birth: new Date('1990-01-01') }) },
    clientPurchase: { findFirst: async () => ({ id: 'purchase' }) },
  });
  const notifications = fakeOf<NotificationsService>({
    createNotification: async (row: CreateNotificationInput) => {
      inbox.push(row);
      return { id: `n-${inbox.length}` };
    },
    getPreferences: async (user_id: string) => ({ user_id, booking_push: true, muted: false }),
    sendPush: async (push: SendPushInput) => {
      recordPush(pushes, push, NOW);
      return QUEUED;
    },
  });
  const calendar = new StubCalendarAdapter();
  const video = new StubVideoAdapter();
  jest.spyOn(calendar, 'cancelEvent').mockImplementation(async (id) => void taken.push(id));
  jest.spyOn(video, 'cancelMeeting').mockImplementation(async (id) => void taken.push(id));
  const scheduling = new SchedulingService(
    prisma,
    fakeOf<AuditService>({ write: async (row: AuditWriteInput) => void audits.push(row) }),
    new SchedulingProviderRegistry(
      calendar,
      new GoogleCalendarAdapter(),
      video,
      new GoogleMeetAdapter(),
      new ZoomVideoAdapter(),
    ),
    new BookingEmitter(notifications, prisma),
  );
  const reflector = new Reflector();
  const module = await Test.createTestingModule({
    controllers: [SchedulingController],
    providers: [{ provide: SchedulingService, useValue: scheduling }],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue(
      new JwtAuthGuard(
        signIn,
        // The token is the name of who signs in.
        fakeOf<JwksVerifierService>({ verify: async (token: string) => ({ sub: token }) }),
        reflector,
        fakeOf<PtmService>({ emit: () => undefined }),
      ),
    )
    .overrideGuard(ClientEntitlementGuard)
    .useValue(new ClientEntitlementGuard(signIn, reflector))
    .compile();
  app = module.createNestApplication({ logger: false });
  app.useGlobalPipes(
    new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
  );
  app.useGlobalFilters(new HttpExceptionFilter());
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterEach(async () => {
  await app.close();
  jest.restoreAllMocks();
  jest.useRealTimers();
});

async function call(who: string, method: string, path: string, body?: Row): Promise<Reply> {
  const res = await fetch(`${base}/scheduling/${path}`, {
    method,
    headers: { authorization: `Bearer ${who}`, 'content-type': 'application/json' },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, body: await res.json() };
}
const stored = (id: string) => db.sessions.find((s) => s.id === id) ?? {};

/** Jordan's Mondays at 9:00 with Sam, all of one row: m1 is January 4, m5 February 1, m12 March 22. */
const mondays = (n = 12) => {
  for (let i = 0; i < n; i++) add(`m${i + 1}`, nine(7 * i), { series_id: 'm1' });
};
const standing = () => db.sessions.filter((s) => s.status === 'scheduled').map((s) => s.id);
const cancel = (who: string, id: string, body: Row = {}) =>
  call(who, 'POST', `sessions/${id}/cancel`, body);
const move = (who: string, id: string, to: Date, body: Row = {}) =>
  call(who, 'POST', `sessions/${id}/reschedule`, {
    start_at: iso(to),
    end_at: iso(plus(to, 60)),
    ...body,
  });
/** The other side changes a session after the first look at it and before the lock is held. */
const inBetween = (id: string, change: Row) => {
  const real = prisma.$transaction;
  jest.spyOn(prisma, '$transaction').mockImplementationOnce((...args: unknown[]) => {
    Object.assign(stored(id), change);
    return Reflect.apply(real, prisma, args);
  });
};
const NO_FIELD = [400, ['property following should not exist']];
const says = (r: Reply) => [r.status, r.body.code ?? r.body.message];


describe('attack', () => {
  const F = { following: true };
  const status = () => Object.fromEntries(db.sessions.map((x) => [x.id, x.status]));
  it('a. the client moves the 3rd past the 5th, the coach cancels the 4th and following, then the same again', async () => {
    mondays();
    const r = await move('jordan', 'm3', nine(29));
    expect([r.status, r.body.status, r.body.repeats]).toEqual([200, 'requested', true]);
    inbox.length = 0; audits.length = 0; pushes.length = 0;
    expect((await cancel('sam', 'm4', F)).status).toBe(200);
    expect(standing()).toEqual(['m1', 'm2']);
    expect(status().m3).toBe('canceled');
    expect([inbox.length, pushes.length, audits.length]).toEqual([1, 1, 10]);
    expect(audits.find((a) => a.targetId === 'm3')?.metadata).toMatchObject({ from: 'requested', to: 'canceled' });
    const again = await cancel('sam', 'm4', F);
    console.log('ATTACK a again', JSON.stringify(says(again)), again.body.message);
    expect(again.status).toBe(409);
    expect([inbox.length, pushes.length, audits.length]).toEqual([1, 1, 10]);
  });
  it('a2. moved past the tapped one, tapped from the 2nd', async () => {
    mondays();
    await move('jordan', 'm3', nine(29));
    expect((await cancel('sam', 'm2', F)).status).toBe(200);
    expect(standing()).toEqual(['m1']);
    expect(status().m3).toBe('canceled');
  });
  it('b. another coach, the last, one alone, the past, a request, the client, decline', async () => {
    mondays(4);
    add('alone', nine(4));
    const lee = await cancel('lee', 'm2', F);
    const leeToday = await cancel('lee', 'm2');
    expect([lee.status, lee.body.message]).toEqual([leeToday.status, leeToday.body.message]);
    const kit = await cancel('kit', 'm2', F);
    expect(says(kit)).toEqual(NO_FIELD);
    expect((await cancel('sam', 'alone', F)).status).toBe(400);
    expect(standing()).toHaveLength(5);
    // The past one.
    Object.assign(stored('m1'), { start_at: plus(NOW, -3000), end_at: plus(NOW, -2940) });
    const past = await cancel('sam', 'm1', F);
    console.log('ATTACK b past', JSON.stringify(says(past)), JSON.stringify(status()), inbox.map((n) => n.body));
    expect(standing()).toEqual(['alone']);
    for (const f of [false, null]) {
      add(`x${f}`, nine(5 + Number(f === null)), { series_id: 'x' });
      expect((await cancel('sam', `x${f}`, { following: f })).status).toBe(200);
      console.log('ATTACK b client sends', f, JSON.stringify(says(await cancel('jordan', 'alone', { following: f }))));
    }
    for (const f of ['true', 1, {}, []])
      expect((await cancel('sam', 'alone', { following: f })).status).toBe(400);
    expect(standing()).toEqual(['alone']);
  });
  it('b2. tapped on a request that waits, and on one whose clear time has passed', async () => {
    mondays(3);
    Object.assign(stored('m1'), { status: 'requested', request_expires_at: plus(NOW, 60) });
    Object.assign(stored('m2'), { status: 'requested', request_expires_at: plus(NOW, -60) });
    const lapsed = await cancel('sam', 'm2', F);
    console.log('ATTACK b2 lapsed', JSON.stringify(says(lapsed)));
    expect(lapsed.status).toBe(409);
    expect((await cancel('sam', 'm1', F)).status).toBe(200);
    expect(status()).toEqual({ m1: 'canceled', m2: 'canceled', m3: 'canceled' });
  });
  it('d. a move with a wrong, old, empty, unreadable time; 364 and 366 days; the client beyond the window', async () => {
    add('s', nine(2));
    for (const bad of ['', 'Monday', 5, {}, '2027-13-45T00:00:00Z'])
      expect([bad, (await move('sam', 's', nine(4), { expected_start_at: bad })).status]).toEqual([bad, 400]);
    expect(says(await move('sam', 's', nine(4), { expected_start_at: iso(nine(1)) }))).toEqual([409, 'SESSION_MOVED']);
    expect(says(await move('jordan', 's', nine(4), { expected_start_at: iso(nine(1)) }))).toEqual([409, 'SESSION_MOVED']);
    expect(stored('s').start_at).toEqual(nine(2));
    // The same instant written in another zone, and null.
    expect((await move('sam', 's', nine(3), { expected_start_at: '2027-01-06T09:00:00-08:00' })).status).toBe(200);
    expect((await move('sam', 's', nine(4), { expected_start_at: null })).status).toBe(200);
    expect((await move('sam', 's', plus(NOW, 364 * 1440))).status).toBe(200);
    const far = await move('sam', 's', plus(NOW, 366 * 1440));
    console.log('ATTACK d 366', JSON.stringify(says(far)), far.body.message);
    expect(far.status).toBe(400);
    add('t', nine(2));
    const c = await move('jordan', 't', plus(NOW, 121 * 1440));
    console.log('ATTACK d client 121', JSON.stringify(says(c)), c.body.message);
    expect(c.status).toBe(400);
    expect((await move('sam', 't', plus(NOW, 3))).status).toBe(400);
  });
});
