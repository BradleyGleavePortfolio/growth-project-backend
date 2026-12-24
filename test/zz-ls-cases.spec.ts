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
const F = { following: true };
const weeks = (n: number) => plus(NOW, n * 7 * 24 * 60);
it('case C1: from a session that has been, the other held ones stay', async () => {
  for (const [i, w] of [-3, -2, -1, 1, 2].entries()) add(`w${i + 1}`, weeks(w), { series_id: 'w1' });
  expect((await cancel('sam', 'w1', F)).status).toBe(200);
  expect(standing()).toEqual(['w2', 'w3']);
  expect(inbox).toHaveLength(1);
});
it('case C2: two presses at once: one answer, one notice', async () => {
  mondays(6);
  const two = await Promise.all([cancel('sam', 'm2', F), cancel('sam', 'm2', F)]);
  expect(two.map(says).sort()).toEqual([[200, undefined], [409, 'SESSION_STATE_CHANGED']]);
  expect([standing(), inbox.length, audits.length]).toEqual([['m1'], 1, 5]);
  void move;
  void iso;
});
