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

void NO_FIELD;
void CALL;
void RequestMethod;
void METHOD_METADATA;
void PATH_METADATA;
void QUEUED;
const lines: string[] = [];
const log = (k: string, v: unknown) => void lines.push(`LSX ${k}: ${JSON.stringify(v)}`);
afterAll(() => console.log(lines.join('\n')));
const F = { following: true };
const weeks = (n: number) => plus(NOW, n * 7 * 24 * 60);

it('U1 from a session that has been', async () => {
  for (const [i, w] of [-3, -2, -1, 1, 2].entries()) add(`w${i + 1}`, weeks(w), { series_id: 'w1' });
  const r = await cancel('sam', 'w1', F);
  log('U1 cancel', says(r));
  log('U1 rows', db.sessions.map((s) => [s.id, iso(s.start_at as Date), s.status]));
  log('U1 told', inbox.map((n) => n.body));
  log('U1 complete w2 after', [
    await call('sam', 'POST', 'sessions/w2/complete', {}).then(says),
    (await call('sam', 'POST', 'sessions/w2/complete', {})).body.message,
  ]);
  log('U1 view of a held one for the coach', (await call('sam', 'GET', 'sessions/w3')).body.status);
  db.sessions.length = 0;
  for (const [i, w] of [-3, -2, -1, 1, 2].entries()) add(`w${i + 1}`, weeks(w), { series_id: 'w1' });
  log('U1 cancellable of a held one', (await call('sam', 'GET', 'sessions/w2')).body.cancellable);
  log('U1 the client on a held one', says(await cancel('jordan', 'w2')));
  log('U1 the coach moves a held one', says(await move('sam', 'w2', weeks(3))));
});

it('U3 the tapped one was moved nearer by the client, the coach sends no start', async () => {
  mondays(6);
  await move('jordan', 'm5', nine(1));
  const told = inbox.length;
  log('U3 with the start on the screen', says(await cancel('sam', 'm5', { ...F, expected_start_at: iso(nine(28)) })));
  log('U3 without', says(await cancel('sam', 'm5', F)));
  log('U3 rows', db.sessions.map((s) => [s.id, iso(s.start_at as Date), s.status]));
  log('U3 told', inbox.slice(told).map((n) => n.body));
});

it('U4 a request whose time to answer has passed follows', async () => {
  add('a', nine(7), { series_id: 'a' });
  add('b', nine(14), { series_id: 'a', status: 'requested', request_expires_at: plus(NOW, -5) });
  log('U4 before', (await call('jordan', 'GET', 'sessions/b')).body.status);
  log('U4', says(await cancel('sam', 'a', F)));
  log('U4 after', [(await call('jordan', 'GET', 'sessions/b')).body.status, inbox.map((n) => n.body)]);
});

it('U5 odd values of the field', async () => {
  for (const who of ['sam', 'jordan', 'olly', 'lee'])
    for (const v of [null, false, 'true', 'false', 1, 0, [true], {}, true]) {
      db.sessions.length = 0;
      mondays(3);
      const r = await cancel(who, 'm1', { following: v });
      log(`U5 ${who} ${JSON.stringify(v)}`, [says(r), standing().length]);
    }
});

it('U6 odd starts of a move', async () => {
  for (const [who, v] of [
    ['sam', null], ['sam', ''], ['sam', '2027-01-06T09:00:00-08:00'], ['sam', '2027-01-06'], ['sam', '2027-01-06T17:00:00.001Z'],
    ['jordan', iso(nine(2))], ['jordan', iso(nine(3))], ['lee', iso(nine(2))],
  ] as const) {
    db.sessions.length = 0;
    add('wed', nine(2));
    log(`U6 ${who} ${v}`, says(await move(who, 'wed', nine(4), { expected_start_at: v })));
  }
});

it('U8 two presses and two moves at once', async () => {
  mondays(6);
  const two = await Promise.all([cancel('sam', 'm2', F), cancel('sam', 'm2', F)]);
  log('U8 presses', [two.map(says), standing(), inbox.length, audits.length]);
  add('wed', nine(2));
  const to = { expected_start_at: iso(nine(2)) };
  const moves = await Promise.all([move('sam', 'wed', nine(4), to), move('sam', 'wed', nine(5), to)]);
  log('U8 moves', [moves.map(says), iso(stored('wed').start_at as Date)]);
});

it('U9 a plain cancel of a row by the owner and by the client takes one', async () => {
  mondays(4);
  log('U9', [says(await cancel('olly', 'm2')), says(await cancel('jordan', 'm3')), standing()]);
  log('U9 told', inbox.map((n) => [n.user_id, n.body]));
});

it('U10 every notice is whole', async () => {
  const seen: string[] = [];
  const emitter = new BookingEmitter(
    fakeOf<NotificationsService>({
      createNotification: async (row: CreateNotificationInput) => ({ id: `${seen.push(row.body)}` }),
      getPreferences: async (user_id: string) => ({ user_id, booking_push: false }),
    }),
    prisma,
  );
  let n = 0;
  const bad: string[] = [];
  for (const zone of ['America/Los_Angeles', null]) {
    db.coachZones.set(SAM, zone);
    for (const nameLen of [1, 3, 20, 31, 32])
      for (const tail of ['', ' session', ' sessions', ' Session', 'session', ' SESSIONS', ' session '])
        for (let k = 0; k <= 120; k += 1) {
          const kind = 'K'.repeat(k) + tail;
          const day = new Date(Date.UTC(2027, k % 12, 1 + ((k * 3) % 28), 17));
          await emitter.emitCancelled({
            recipientUserId: 'jordan', recipientRole: 'client', cancellingPartyDisplayName: 'N'.repeat(nameLen),
            otherUserId: SAM, sessionId: 's', sessionTypeName: kind, scheduledAt: day, cancelReason: null, several: true,
          });
          n++;
          const body = seen[seen.length - 1];
          const good = zone
            ? /^N+ cancelled your .*sessions from (Mon|Tue|Wed|Thu|Fri|Sat|Sun), [A-Z][a-z]{2} \d{1,2} on\. You can book a new time in Calendar\.$/i
            : /^N+ cancelled your coming .*sessions\. You can book a new time in Calendar\.$/i;
          if (body.length > 160 || !good.test(body) || /  /.test(body)) bad.push(`${body.length} ${body}`);
        }
  }
  log('U10', { n, bad: bad.length, first: bad.slice(0, 6) });
  await emitter.emitCancelled({
    recipientUserId: 'jordan', recipientRole: 'client', cancellingPartyDisplayName: 'N'.repeat(32), otherUserId: SAM,
    sessionId: 's', sessionTypeName: 'Strength ' + 'y'.repeat(35) + '\u{1F4AA}'.repeat(10), scheduledAt: nine(0), cancelReason: null, several: true,
  });
  log('U10 emoji', [seen[seen.length - 1], /[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(seen[seen.length - 1])]);
}, 120_000);
