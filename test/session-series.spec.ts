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
const STRENGTH = '10000000-0000-4000-8000-000000000001';
const CALL = '10000000-0000-4000-8000-000000000002';
/** What the mark of a row holds in these tests: no answer may say it. */
const ROW = 'first-session-of-the-row';
/** 9:00 in Los Angeles, `days` after Monday, January 4 (winter time until March 14). */
const nine = (days: number) => new Date(Date.UTC(2027, 0, 4 + days, days < 69 ? 17 : 16));
const iso = (d: Date) => d.toISOString();
const plus = (d: Date, minutes: number) => new Date(d.getTime() + minutes * MINUTE);

let db: SchedulingFakeDb;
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
    coach_id: 'sam',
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
  db.addUser({ id: 'sam', name: 'Sam', role: 'coach' });
  db.addUser({ id: 'lee', name: 'Lee', role: 'coach' });
  db.addUser({ id: 'olly', name: 'Olly', role: 'owner' });
  db.addUser({ id: 'jordan', name: 'Jordan', role: 'student', coach_id: 'sam' });
  db.addUser({ id: 'kit', name: 'Kit', role: 'student', coach_id: 'sam' });
  const kind = { coach_id: 'sam', duration_minutes: 60 };
  db.addSessionType({ ...kind, id: STRENGTH, name: 'Strength' });
  db.addSessionType({ ...kind, id: CALL, name: 'Call', auto_approve: true });
  for (const day of [0, 1, 2, 3, 4, 5, 6]) db.addWindow('sam', day, 6 * 60, 22 * 60);

  const signIn = fakeOf<PrismaService>({
    user: {
      findUnique: async (args: { where: { supabase_id: string } }) =>
        db.users.find((u) => u.id === args.where.supabase_id) ?? null,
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
    asPrisma(db),
    fakeOf<AuditService>({ write: async (row: AuditWriteInput) => void audits.push(row) }),
    new SchedulingProviderRegistry(
      calendar,
      new GoogleCalendarAdapter(),
      video,
      new GoogleMeetAdapter(),
      new ZoomVideoAdapter(),
    ),
    new BookingEmitter(notifications, asPrisma(db)),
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
        // The token is the id of who signs in.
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

describe('3. both sides read `repeats`; the mark of the row stays on the server', () => {
  const later = nine(35);
  const past = plus(NOW, -120);
  type Case = {
    who: string[];
    /** What the session is before the call. */
    is?: Row;
    path?: string;
    body?: Row;
  };
  /** Every route of the scheduling controller that answers with a session. */
  const ROUTES: Record<string, Case> = {
    'GET sessions': { who: ['sam', 'jordan', 'olly'] },
    'GET sessions/:id': { who: ['sam', 'jordan', 'olly'] },
    'POST sessions': {
      who: ['jordan'],
      body: {
        coach_id: 'sam',
        session_type_id: CALL,
        title: 'Call',
        start_at: iso(nine(8)),
        end_at: iso(plus(nine(8), 60)),
      },
    },
    'POST sessions/:id/approve': { who: ['sam'], is: { status: 'requested' }, body: {} },
    'POST sessions/:id/decline': { who: ['sam'], is: { status: 'requested' }, body: {} },
    'POST sessions/:id/reschedule': {
      who: ['sam', 'jordan'],
      body: { start_at: iso(later), end_at: iso(plus(later, 60)) },
    },
    'POST sessions/:id/cancel': { who: ['sam', 'jordan'], body: {} },
    'POST sessions/:id/complete': { who: ['sam'], is: { start_at: past }, body: {} },
    'POST sessions/:id/no-show': { who: ['sam'], is: { start_at: past }, body: {} },
    'POST sessions/:id/manual-video-link': {
      who: ['sam'],
      body: { video_url: 'https://example.com/room' },
    },
    'PUT sessions/:id/recap': {
      who: ['sam'],
      is: { start_at: past, status: 'completed' },
      body: { recap: 'Good work.' },
    },
    'GET coach/calendar': {
      who: ['sam'],
      path: `coach/calendar?from=${iso(nine(0))}&to=${iso(nine(7))}`,
    },
  };

  it('3. the table has every route of the controller that answers with a session', () => {
    const own = SchedulingController.prototype;
    const answers = Object.getOwnPropertyNames(own)
      .map((name) => Reflect.get(own, name))
      .filter((handler) => Reflect.hasMetadata(PATH_METADATA, handler))
      .map(
        (handler) =>
          `${RequestMethod[Reflect.getMetadata(METHOD_METADATA, handler)]} ${Reflect.getMetadata(PATH_METADATA, handler)}`,
      )
      .filter((route) => / (sessions(\/|$)|coach\/calendar$)/.test(route));
    expect(answers.sort()).toEqual(Object.keys(ROUTES).sort());
  });

  const cases = Object.entries(ROUTES).flatMap(([route, c]) =>
    c.who.flatMap((who) =>
      [ROW, null].map((mark) => [route, who, mark ? 'of a row' : 'alone', mark, c] as const),
    ),
  );
  it.each(cases)('3. %s, read by %s, a session %s', async (route, who, _what, mark, c) => {
    const start = (c.is?.start_at as Date | undefined) ?? nine(3);
    add('s1', start, { ...c.is, end_at: plus(start, 60), series_id: mark });
    const [method, path] = route.split(' ');
    const r = await call(who, method, c.path ?? path.replace(':id', 's1'), c.body);
    expect([r.status, r.body.message]).toEqual([route === 'POST sessions' ? 201 : 200, undefined]);
    const sessions = [r.body.sessions ?? r.body].flat() as Row[];
    expect(sessions).toHaveLength(1);
    // A session that was just booked stands alone; the other one keeps what it is.
    expect(sessions[0].repeats).toBe(route === 'POST sessions' ? false : mark !== null);
    expect(JSON.stringify(r.body)).not.toMatch(new RegExp(`series_id|${ROW}`));
    expect(stored('s1').series_id).toBe(mark);
  });

  it('2. a move keeps the mark, also one of the client that asks the coach again', async () => {
    add('s1', nine(3), { series_id: ROW });
    const to = (d: Date) => ({ start_at: iso(d), end_at: iso(plus(d, 60)) });
    const mine = await call('jordan', 'POST', 'sessions/s1/reschedule', to(nine(4)));
    expect(mine.body).toMatchObject({ status: 'requested', repeats: true });
    const sams = await call('sam', 'POST', 'sessions/s1/reschedule', to(nine(5)));
    expect(sams.body).toMatchObject({ status: 'requested', repeats: true });
    expect(stored('s1')).toMatchObject({ series_id: ROW, start_at: nine(5) });
  });
});
