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
        coach_id: SAM,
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
    'GET coach/calendar/month': {
      who: ['sam'],
      path: `coach/calendar/month?from=${iso(nine(0))}&to=${iso(nine(35))}`,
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
      .filter((route) => / (sessions(\/|$)|coach\/calendar(\/|$))/.test(route));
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

describe('4. a move', () => {
  it('4. (check 3) of a session that was moved a moment ago changes nothing and says so', async () => {
    add('wed', nine(2));
    await move('jordan', 'wed', nine(3));
    const [before, told] = [{ ...stored('wed') }, inbox.length];
    const r = await move('sam', 'wed', nine(4), { expected_start_at: iso(nine(2)) });
    expect(says(r)).toEqual([409, 'SESSION_MOVED']);
    expect(r.body.message).toMatch(/^This session moved to a new time a moment ago\./);
    expect([stored('wed'), inbox.length]).toEqual([before, told]);
    // The time that stands now is the right one; an answer without a time is as before.
    expect((await move('sam', 'wed', nine(4), { expected_start_at: iso(nine(3)) })).status).toBe(
      200,
    );
    expect((await move('sam', 'wed', nine(5))).status).toBe(200);
  });

  it('4. reads the time again once it holds the calendar', async () => {
    add('wed', nine(2));
    const other = { start_at: nine(3), end_at: plus(nine(3), 60) };
    inBetween('wed', other);
    const r = await move('sam', 'wed', nine(4), { expected_start_at: iso(nine(2)) });
    expect([says(r), stored('wed')]).toMatchObject([[409, 'SESSION_MOVED'], other]);
    // Without the field: the words of today.
    inBetween('wed', { start_at: nine(2) });
    expect(says(await move('sam', 'wed', nine(4)))).toEqual([409, 'SESSION_STATE_CHANGED']);
    expect((await move('sam', 'wed', nine(4), { expected_start_at: 'Monday' })).status).toBe(400);
  });

  it('4. (check 4) a coach moves a session up to 365 days ahead, and it stays in its row', async () => {
    add('last', nine(197), { series_id: ROW });
    expect((await move('sam', 'last', nine(198))).body).toMatchObject({ repeats: true });
    expect(stored('last')).toMatchObject({ series_id: ROW, start_at: nine(198) });
    expect((await move('sam', 'last', plus(NOW, 365 * 24 * 60))).status).toBe(200);
    const far = plus(NOW, 366 * 24 * 60);
    expect(says(await move('sam', 'last', far))).toEqual([400, 'BEYOND_BOOKING_HORIZON']);
    // A client keeps the booking window of the coach, 120 days here.
    add('near', nine(3));
    expect(says(await move('jordan', 'near', nine(130)))).toEqual([400, 'BEYOND_BOOKING_HORIZON']);
  });
});

describe('5. cancel this session and all that follow', () => {
  const LOCK = 'Several of your sessions were cancelled. Open the app to see the details.';
  const following = { following: true };

  it('5. (checks 1 and 5) from February 1 on: the row ends there, Jordan is told once, another session stays', async () => {
    mondays();
    // One of the row was moved off its Monday; one of Jordan's own stands there at the same hour.
    Object.assign(stored('m8'), { start_at: nine(51), end_at: plus(nine(51), 60) });
    add('own', nine(49));
    const copies = { calendar_event_id: 'event', video_meeting_id: 'room', video_provider: 'zoom' };
    Object.assign(stored('m7'), copies);
    const r = await cancel('sam', 'm5', { ...following, expected_start_at: iso(nine(28)) });
    expect([r.status, r.body]).toMatchObject([
      200,
      { id: 'm5', status: 'canceled', repeats: true },
    ]);
    expect(standing()).toEqual(['m1', 'm2', 'm3', 'm4', 'own']);
    expect(stored('m12')).toMatchObject({ status: 'canceled', ended_at: NOW, series_id: 'm1' });
    expect(inbox).toHaveLength(1);
    expect(inbox[0]).toMatchObject({
      user_id: 'jordan',
      kind: 'booking_cancelled',
      body: 'Sam cancelled 8 of your Strength sessions, from Mon, Feb 1 on. Calendar shows what still stands.',
      payload: { title: 'Sessions cancelled', sessionId: 'm5' },
    });
    expect(pushes).toHaveLength(1);
    expect(pushes[0]).toMatchObject({ userId: 'jordan', title: 'Sessions cancelled', body: LOCK });
    const written = [5, 6, 7, 8, 9, 10, 11, 12].map((n) => `session.canceled m${n}`);
    expect(audits.map((a) => `${a.action} ${a.targetId}`).sort()).toEqual(
      [...written, 'session.provider.canceled m7'].sort(),
    );
    expect(taken.sort()).toEqual(['event', 'room']);
  });

  it('5. (check 2) without the field one session is cancelled, in the words of today', async () => {
    mondays();
    expect((await cancel('sam', 'm5')).status).toBe(200);
    expect(standing()).toHaveLength(11);
    const body =
      'Sam cancelled the Strength on Mon, Feb 1, 9:00 AM PST. You can book a new time in Calendar.';
    expect(inbox).toMatchObject([{ body, payload: { title: 'Session cancelled' } }]);
    // The last one of a row, with the field: nothing follows, so the same notice.
    expect((await cancel('sam', 'm12', following)).status).toBe(200);
    expect(inbox[1]).toMatchObject({ payload: { title: 'Session cancelled' } });
    expect([standing().length, pushes[1].title]).toEqual([10, pushes[0].title]);
  });

  it('5. takes what still holds time and starts later, wherever it was moved, and nothing else', async () => {
    mondays(6);
    const at = (d: Date) => ({ start_at: d, end_at: plus(d, 60) });
    Object.assign(stored('m2'), at(nine(50))); // moved past the others: it follows
    Object.assign(stored('m6'), at(nine(1))); // moved before: it does not
    const holds = ['requested', 'pending_provider'];
    holds.forEach((status, i) => add(status, nine(60 + i), { status, series_id: 'm1' }));
    const others = [
      ...['completed', 'no_show', 'declined', 'canceled', 'expired'].map((status) => ({ status })),
      { series_id: 'another' },
      { coach_id: 'lee' },
      { client_id: 'kit' },
    ].map((more, i) => String(add(`o${i}`, nine(70 + i), { series_id: 'm1', ...more }).id));
    const before = structuredClone(others.map(stored));
    expect((await cancel('sam', 'm3', following)).status).toBe(200);
    for (const id of [...holds, 'm2', 'm3', 'm4', 'm5'])
      expect([id, stored(id).status]).toEqual([id, 'canceled']);
    expect([stored('m1').status, stored('m6').status]).toEqual(['scheduled', 'scheduled']);
    expect(others.map(stored)).toEqual(before);
    expect(inbox).toHaveLength(1);
  });

  it('1. pressed on a session of last week: that one and the three ahead, what has started stays', async () => {
    const DAY = 24 * 60;
    const at = { pressed: -8 * DAY, before: -15 * DAY, yesterday: -DAY, begun: -10 };
    const ahead = { a1: 60, a2: 7 * DAY, a3: 14 * DAY };
    for (const [id, minutes] of Object.entries({ ...at, ...ahead }))
      add(id, plus(NOW, minutes), { series_id: 'before', calendar_event_id: `event of ${id}` });
    const stay = ['before', 'yesterday', 'begun'];
    const before = structuredClone(stay.map(stored));
    expect((await cancel('sam', 'pressed', following)).status).toBe(200);
    expect(stay.map(stored)).toEqual(before);
    const gone = ['a1', 'a2', 'a3', 'pressed'];
    expect(gone.map((id) => stored(id).status)).toEqual(gone.map(() => 'canceled'));
    const written = audits.filter((a) => a.action === 'session.canceled').map((a) => a.targetId);
    expect(written.sort()).toEqual(gone);
    expect(taken.sort()).toEqual(gone.map((id) => `event of ${id}`));
    expect(inbox.map((n) => n.body)).toEqual([
      'Sam cancelled 4 of your Strength sessions, from Thu, Dec 24 on. Calendar shows what still stands.',
    ]);
  });

  it('1. a session of the row that starts while the press waits for the calendar stays', async () => {
    add('pressed', plus(NOW, -7 * 24 * 60), { series_id: ROW });
    add('starts', plus(NOW, 1), { series_id: ROW });
    add('ahead', nine(7), { series_id: ROW });
    const r = await db.whileCalendarIsHeld(
      SAM,
      () => cancel('sam', 'pressed', following),
      () => jest.setSystemTime(plus(NOW, 2)),
    );
    expect([r.status, standing()]).toEqual([200, ['starts']]);
    expect(stored('ahead')).toMatchObject({ status: 'canceled', ended_at: plus(NOW, 2) });
  });

  it('6. each audit row says the reason, and the status that session had before', async () => {
    mondays(3);
    Object.assign(stored('m2'), { status: 'requested' });
    await cancel('sam', 'm1', { ...following, reason: 'Away' });
    expect(audits.map((a) => [a.targetId, a.metadata])).toEqual([
      ['m1', { from: 'scheduled', to: 'canceled', reason: 'Away' }],
      ['m2', { from: 'requested', to: 'canceled', reason: 'Away' }],
      ['m3', { from: 'scheduled', to: 'canceled', reason: 'Away' }],
    ]);
  });

  it('5. refused, and nothing is cancelled: no row, another time, moved in between, not the coach', async () => {
    mondays(3);
    add('alone', nine(4));
    const none = await cancel('sam', 'alone', following);
    expect([none.status, none.body.message]).toEqual([400, 'This session does not repeat.']);
    const old = { ...following, expected_start_at: iso(nine(8)) };
    expect(says(await cancel('sam', 'm2', old))).toEqual([409, 'SESSION_MOVED']);
    inBetween('m2', { start_at: nine(8), end_at: plus(nine(8), 60) });
    expect(says(await cancel('sam', 'm2', following))).toEqual([409, 'SESSION_MOVED']);
    expect((await cancel('lee', 'm2', following)).status).toBe((await cancel('lee', 'm2')).status);
    for (const who of ['jordan', 'olly'])
      expect(says(await cancel(who, 'm2', following))).toEqual(NO_FIELD);
    for (const route of ['decline', 'no-show'])
      expect(says(await call('sam', 'POST', `sessions/m2/${route}`, following))).toEqual(NO_FIELD);
    expect([standing().length, inbox, audits]).toEqual([4, [], []]);
  });

  const END = ' Calendar shows what still stands.';
  it.each([
    ['Strength session', nine(0), 'Sam cancelled 2 of your Strength sessions, from Mon, Jan 4 on.'],
    ['Morning sessions', nine(1), 'Sam cancelled 2 of your Morning sessions, from Tue, Jan 5 on.'],
    [null, nine(0), 'Sam cancelled 2 of your sessions, from Mon, Jan 4 on.'],
    [null, 'no zone', 'Sam cancelled 2 of your coming sessions.'],
    ['Strength', 'no zone', 'Sam cancelled 2 of your coming Strength sessions.'],
    ['Strength', 'Asia/Tokyo', 'Sam cancelled 2 of your Strength sessions, from Tue, Jan 5 on.'],
  ])('5. words: %s, %s', async (kind, when, words) => {
    const start = when instanceof Date ? when : nine(0);
    if (when === 'no zone') db.coachZones.set(SAM, null);
    if (when === 'Asia/Tokyo') db.suppliedZones.set('jordan', when);
    Object.assign(db.sessionTypes.find((t) => t.id === STRENGTH) ?? {}, { name: kind });
    const more = { series_id: ROW, session_type_id: kind ? STRENGTH : null };
    add('a', start, more);
    add('b', plus(start, 24 * 60), more);
    await cancel('sam', 'a', following);
    expect(inbox.map((n) => n.body)).toEqual([words + END]);
  });

  it.each(['America/Los_Angeles', null])(
    '4. words: a name of 32, a kind of 60 and 52 sessions: only the kind is cut, zone %s',
    async (zone) => {
      db.coachZones.set(SAM, zone);
      Object.assign(db.users[0], { name: 'Sam'.padEnd(32, 'x') });
      Object.assign(db.sessionTypes[0], { name: 'Strength '.padEnd(60, 'y') });
      const wed = new Date('2027-09-22T16:00:00.000Z');
      add('a', wed, { series_id: ROW });
      for (let i = 1; i < 52; i++) add(`w${i}`, plus(wed, i * 24 * 60), { series_id: ROW });
      await cancel('sam'.padEnd(32, 'x'), 'a', following);
      const [{ body }] = inbox;
      expect(body).toHaveLength(160);
      expect(body).toMatch(/^Samx{29} cancelled 52 of your (coming )?Strength y+ sessions/);
      expect(
        body.endsWith(`${zone ? ' sessions, from Wed, Sep 22 on.' : ' sessions.'}${END}`),
      ).toBe(true);
    },
  );
});

it('6. a busy calendar speaks to a coach in the words for a coach, and to a client as today', async () => {
  mondays(3);
  jest
    .spyOn(prisma, '$transaction')
    .mockRejectedValue(Object.assign(new TypeError('busy'), { code: 'P2028' }));
  const coach = 'Your calendar is busy right now. Wait a few seconds, then try again.';
  const client = /^Your coach's calendar is busy with other bookings right now\./;
  const answers = [
    await cancel('sam', 'm1', { following: true }),
    await move('sam', 'm1', nine(3)),
    await move('jordan', 'm1', nine(3)),
  ];
  expect(answers.map(says)).toEqual(Array(3).fill([503, 'CALENDAR_BUSY']));
  expect(answers.map((r) => r.body.message)).toEqual([coach, coach, expect.stringMatching(client)]);
  expect([standing().length, inbox]).toEqual([3, []]);
});
