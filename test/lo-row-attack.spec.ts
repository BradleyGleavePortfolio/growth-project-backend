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


const following = { following: true };
const at = (d: Date) => ({ start_at: d, end_at: plus(d, 60) });
const status = (id: string) => stored(id).status;

describe('LO attack, on the double', () => {
  it('LO-1 following on an old session: the held ones between it and now', async () => {
    // Held and never marked: they stay scheduled. Dec 14, 21, 28; then Jan 4 ...
    ['p1', 'p2', 'p3'].forEach((id, i) => add(id, nine(-21 + 7 * i), { series_id: 'p1' }));
    for (let i = 0; i < 3; i++) add(`m${i + 1}`, nine(7 * i), { series_id: 'p1' });
    const r = await cancel('sam', 'p1', following);
    console.log('LO-1', r.status, JSON.stringify(db.sessions.map((s) => [s.id, s.status])), inbox.map((n) => n.body));
    expect([status('p2'), status('p3')]).toEqual(['scheduled', 'scheduled']);
  });

  it('LO-2 a session under way: it and the later ones go', async () => {
    add('now', plus(NOW, -30), { series_id: 'now' });
    add('held', nine(-7), { series_id: 'now' });
    add('m1', nine(7), { series_id: 'now' });
    expect((await cancel('sam', 'now', following)).status).toBe(200);
    expect([status('held'), status('now'), status('m1')]).toEqual(['scheduled', 'canceled', 'canceled']);
    console.log('LO-2', inbox.map((n) => n.body));
  });

  it('LO-3 two rows of one kind, Mondays and Thursdays: only the Mondays go; the line', async () => {
    mondays(12);
    for (let i = 0; i < 12; i++) add(`t${i + 1}`, nine(3 + 7 * i), { series_id: 't1' });
    expect((await cancel('sam', 'm5', following)).status).toBe(200);
    expect(standing().filter((id) => String(id).startsWith('t'))).toHaveLength(12);
    expect(standing().filter((id) => String(id).startsWith('m'))).toEqual(['m1', 'm2', 'm3', 'm4']);
    console.log('LO-3', inbox.map((n) => n.body));
  });

  it('LO-4 the one pressed was moved past others: they stay', async () => {
    mondays(12);
    Object.assign(stored('m5'), at(nine(51)));
    expect((await cancel('sam', 'm5', following)).status).toBe(200);
    expect(standing()).toEqual(['m1', 'm2', 'm3', 'm4', 'm6', 'm7', 'm8']);
    expect(inbox.map((n) => n.body)[0]).toContain('from Wed, Feb 24 on');
  });

  it('LO-5 the reason and the status before stand on every audit row', async () => {
    mondays(3);
    Object.assign(stored('m2'), { status: 'requested' });
    Object.assign(stored('m3'), { status: 'pending_provider' });
    await cancel('sam', 'm1', { ...following, reason: 'Away' });
    expect(audits.map((a) => [a.targetId, a.actorId, a.targetUserId, a.metadata])).toEqual([
      ['m1', SAM, 'jordan', { from: 'scheduled', to: 'canceled', reason: 'Away' }],
      ['m2', SAM, 'jordan', { from: 'requested', to: 'canceled', reason: 'Away' }],
      ['m3', SAM, 'jordan', { from: 'pending_provider', to: 'canceled', reason: 'Away' }],
    ]);
    expect(db.sessions.map((s) => s.end_reason)).toEqual(['Away', 'Away', 'Away']);
  });

  it('LO-6 following false or null is one; anything else is refused', async () => {
    mondays(6);
    expect((await cancel('sam', 'm1', { following: false })).status).toBe(200);
    expect((await cancel('sam', 'm2', { following: null })).status).toBe(200);
    expect(standing()).toEqual(['m3', 'm4', 'm5', 'm6']);
    for (const v of ['true', 1, [], {}, 'false'])
      expect([v, (await cancel('sam', 'm3', { following: v })).status]).toEqual([v, 400]);
    for (const v of [true, false, null, 'x'])
      expect([v, (await cancel('jordan', 'm3', { following: v })).status]).toEqual([v, 400]);
    expect(standing()).toEqual(['m3', 'm4', 'm5', 'm6']);
  });

  it('LO-7 a move keeps the rules of today for the coach', async () => {
    add('a', nine(3));
    add('b', nine(4));
    add('gone', plus(NOW, -10));
    expect(says(await move('sam', 'a', nine(4)))).toEqual([409, 'SLOT_TAKEN']);
    expect(says(await move('sam', 'a', plus(NOW, 4)))).toEqual([400, 'SESSION_IN_PAST']);
    expect(says(await move('sam', 'gone', nine(5)))).toEqual([409, 'SESSION_STARTED']);
    expect(says(await move('sam', 'a', nine(5), { expected_start_at: '' }))[0]).toBe(400);
    expect(says(await move('sam', 'a', nine(5), { expected_start_at: null }))[0]).toBe(200);
    // Whole day, 11 pm: outside the hours of the coach, allowed for the coach as today.
    expect((await move('sam', 'a', plus(nine(5), 14 * 60))).status).toBe(200);
    const told = inbox.length;
    expect(says(await move('jordan', 'b', nine(6), { expected_start_at: iso(nine(9)) }))).toEqual([
      409,
      'SESSION_MOVED',
    ]);
    expect([stored('b').start_at, inbox.length]).toEqual([nine(4), told]);
    expect(says(await move('jordan', 'b', plus(nine(6), 14 * 60)))).toEqual([409, 'SLOT_UNAVAILABLE']);
  });

  it('LO-8 a request in the row whose time to answer has passed, and nothing else after', async () => {
    mondays(1);
    add('late', nine(7), {
      series_id: 'm1',
      status: 'requested',
      request_expires_at: plus(NOW, -5),
    });
    const r = await cancel('sam', 'm1', following);
    console.log('LO-8', r.status, status('late'), inbox.map((n) => n.body), pushes.map((p) => p.body));
    expect(status('late')).toBe('canceled');
  });

  it('LO-9 the words for every length of kind and name', async () => {
    const real = new BookingEmitter(
      fakeOf<NotificationsService>({
        createNotification: async (row: CreateNotificationInput) => {
          inbox.push(row);
          return { id: 'n' };
        },
        getPreferences: async (user_id: string) => ({ user_id, booking_push: false, muted: false }),
      }),
      prisma,
    );
    add('s', new Date('2027-09-22T16:00:00.000Z'), { series_id: 's' });
    const bad: string[] = [];
    for (const zone of ['America/Los_Angeles', null]) {
      db.coachZones.set(SAM, zone);
      for (const name of [3, 17, 32])
        for (let n = 1; n <= 120; n++)
          for (const end of ['', ' session', ' Sessions', ' Session']) {
            const kind = ('K'.repeat(n) + end).slice(-120);
            inbox.length = 0;
            await real.emitCancelled({
              recipientUserId: 'jordan',
              recipientRole: 'client',
              cancellingPartyDisplayName: 'S'.repeat(name),
              otherUserId: SAM,
              sessionId: 's',
              sessionTypeName: kind,
              scheduledAt: new Date('2027-09-22T16:00:00.000Z'),
              cancelReason: null,
              several: true,
            });
            const body = inbox[0].body;
            const whole =
              body.length <= 160 &&
              / [sS]essions( from Wed, Sep 22 on)?\. You can book a new time in Calendar\.$/.test(body) &&
              body.includes('from Wed, Sep 22 on') === (zone !== null) &&
              !/ {2}|sessions sessions|sessionss/i.test(body);
            if (!whole) bad.push(`${name}/${n}/${end}: ${body}`);
          }
    }
    expect(bad.slice(0, 5)).toEqual([]);
  });

  it('LO-10 an owner account on a single cancel and a move: as today', async () => {
    mondays(2);
    expect((await cancel('olly', 'm1')).status).toBe(200);
    expect((await move('olly', 'm2', nine(300))).status).toBe(200);
    expect(inbox.map((n) => n.payload)).toMatchObject([{ title: 'Session cancelled' }, {}]);
  });

  it('LO-11 the same cancel twice at once, on the double', async () => {
    mondays(5);
    const both = await Promise.all([cancel('sam', 'm2', following), cancel('sam', 'm2', following)]);
    expect(both.map((r) => r.status).sort()).toEqual([200, 409]);
    expect([inbox.length, audits.length]).toEqual([1, 4]);
  });
});
