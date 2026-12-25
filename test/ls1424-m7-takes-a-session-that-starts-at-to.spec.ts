/**
 * COACH-WEEK-BE: GET /scheduling/coach/calendar over HTTP: the real controller
 * with its two real guards, the real SchedulingService and the in-memory
 * Prisma double (test/utils/scheduling-fake-db.ts). Who may ask, which ranges
 * are taken, which sessions are in the answer, that nothing held reads as
 * open, and what the read costs. The kinds of stretch themselves are in
 * slot-computer-calendar.spec.ts. COACH-MONTH-BE: the same of
 * GET /scheduling/coach/calendar/month, held against the weeks.
 */
import 'reflect-metadata';
jest.mock('../src/scheduling/scheduling-coach-calendar.service', () =>
  jest.requireActual('../src/scheduling/ls1424-m7-takes-a-session-that-starts-at-to.service'),
);
import type { AddressInfo } from 'node:net';
import type { INestApplication } from '@nestjs/common';
import { Reflector } from '@nestjs/core';
import { Test } from '@nestjs/testing';
import type { AuditService } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import type { JwksVerifierService } from '../src/auth/jwks.service';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import type { PrismaService } from '../src/prisma.service';
import type { PtmService } from '../src/ptm/ptm.service';
import { SchedulingController } from '../src/scheduling/scheduling.controller';
import type { CoachCalendarPayload } from '../src/scheduling/scheduling-coach-calendar.service';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import type { ActorContext } from '../src/scheduling/scheduling.types';
import { fakeOf } from './ai-egress/ai-egress.fakes';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';

// Wednesday 2026-10-14, 9:41 in Los Angeles (UTC-7).
const NOW = new Date('2026-10-14T16:41:00.000Z');
const MINUTE = 60_000;
const DAY = 24 * 60 * MINUTE;
const la = (day: number, time: string) => new Date(`2026-10-${day}T${time}:00-07:00`);
const range = (from: Date, to: Date) => ({ from: from.toISOString(), to: to.toISOString() });
const WEEK = range(la(12, '00:00'), la(19, '00:00'));
const NOT_A_COACH = 'Your calendar belongs to a coach account. Sign in as the coach to see it.';
const NOT_READ = 'Those days could not be read. Reload Calendar.';
const TOO_LONG = 'Ask for at most 8 days at a time.';

const CLIENT: ActorContext = { id: 'client-1', role: 'student', email: null, coach_id: 'coach-1' };
const GONE = { id: 'gone', coach_id: 'coach-1', name: 'Old call', duration_minutes: 30 };
const ON_THE_TEAM = { sub_coach_id: 'coach-1', head_coach_id: 'coach-2' };

type Reply = { status: number; body: CoachCalendarPayload & { code?: string; message?: string } };

let db: SchedulingFakeDb;
let paid: boolean;
let scheduling: SchedulingService;
let app: INestApplication;
let base: string;

/** A session of coach-1 with client-1, 30 minutes long unless `minutes` says so. */
function add(id: string, start: Date, more: Record<string, unknown> = {}, minutes = 30) {
  return db.addSession({
    id,
    coach_id: 'coach-1',
    client_id: 'client-1',
    session_type_id: 'call',
    status: 'scheduled',
    start_at: start,
    end_at: new Date(start.getTime() + minutes * MINUTE),
    ...more,
  });
}

/** What coach-1 saved on the booking options. */
const options = (saved: Record<string, unknown>) =>
  Object.assign(db.users[0].coach_profile ?? {}, saved);

/** The arguments of every findMany, findUnique and findFirst of every table from now on. */
function everyRead(): unknown[] {
  const reads: unknown[] = [];
  for (const table of Object.values(db)) {
    for (const [name, read] of Object.entries(table ?? {})) {
      if (!name.startsWith('find') || typeof read !== 'function') continue;
      Object.assign(table, {
        [name]: (args: unknown) => {
          reads.push(args);
          return read(args);
        },
      });
    }
  }
  return reads;
}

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
  paid = true;
  db = new SchedulingFakeDb();
  db.addUser({ id: 'coach-1', name: 'Coach Kim', role: 'coach' });
  db.addUser({ id: 'coach-2', name: 'Coach Lee', role: 'coach' });
  db.addUser({ id: 'owner-1', name: 'Olly', role: 'owner' });
  db.addUser({ id: 'client-1', name: 'Ana', role: 'student', coach_id: 'coach-1' });
  db.addUser({ id: 'client-2', name: 'Bo', role: 'student', coach_id: 'coach-2' });
  for (const coach_id of ['coach-1', 'coach-2']) {
    const id = coach_id === 'coach-1' ? 'call' : 'call-2';
    db.addSessionType({ id, coach_id, name: 'Call', duration_minutes: 30 });
    for (const day of [1, 2, 3, 4, 5]) db.addWindow(coach_id, day, 9 * 60, 17 * 60);
  }
  const signIn = fakeOf<PrismaService>({
    user: {
      findUnique: async (args: { where: { supabase_id: string } }) =>
        db.users.find((u) => u.id === args.where.supabase_id) ?? null,
    },
    userProfile: { findUnique: async () => ({ date_of_birth: new Date('1990-01-01') }) },
    clientPurchase: { findFirst: async () => (paid ? { id: 'purchase' } : null) },
  });
  const reflector = new Reflector();
  scheduling = new SchedulingService(asPrisma(db), fakeOf<AuditService>({}));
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
  app = module.createNestApplication();
  await app.listen(0, '127.0.0.1');
  base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
});
afterEach(async () => {
  await app.close();
  jest.useRealTimers();
});

async function get(path: string, who: string | null = 'coach-1'): Promise<Reply> {
  const headers: Record<string, string> = who ? { authorization: `Bearer ${who}` } : {};
  const res = await fetch(`${base}${path}`, { headers });
  return { status: res.status, body: await res.json() };
}
const calendar = (query: Record<string, string> = WEEK, who?: string | null) =>
  get(`/scheduling/coach/calendar?${new URLSearchParams(query)}`, who);
const ids = (r: Reply) => r.body.sessions.map((s) => s.id);
/** What the answer says of this minute, or of the session that stands on it. */
const at = (r: Reply, time: Date) =>
  [...r.body.sessions.map((s) => ({ ...s, kind: s.id })), ...r.body.stretches].find(
    (s) => +new Date(s.start_at) <= +time && +new Date(s.end_at) > +time,
  )?.kind;

describe('who may read the coach calendar', () => {
  it('a coach reads the own week whole, with the own rules beside it and not worked in', async () => {
    options({
      booking_min_notice_minutes: 7200,
      booking_window_days: 1,
      booking_buffer_before_min: 5,
      booking_buffer_after_min: 10,
      booking_daily_max: 1,
    });
    add('s1', la(14, '10:00'));
    const dayOff = {
      kind: 'holiday',
      start_minute: null,
      end_minute: null,
      note: 'Family',
    } as const;
    db.addOverride({ coach_id: 'coach-1', date: '2026-10-15', ...dayOff });
    const { status, body } = await calendar();
    expect(status).toBe(200);
    const { sessions, stretches, ...rest } = body;
    expect(rest).toEqual({
      ...WEEK,
      timezone: 'America/Los_Angeles',
      generated_at: NOW.toISOString(),
      min_notice_minutes: 7200,
      booking_window_days: 1,
      full_days: [{ date: '2026-10-14', taken: 1, max: 1 }],
    });
    expect(sessions.map((s) => s.id)).toEqual(['s1']);
    // Two breaks around the session, and four times the hours of a day that is not full.
    expect(stretches.map((s) => s.kind.slice(0, 5)).join(' ')).toBe(
      'outsi open outsi open outsi not_b break break not_b outsi time_ outsi open outsi',
    );
    const breaks = stretches.filter((s) => s.kind === 'break').map((s) => new Date(s.start_at));
    expect(breaks).toEqual([la(14, '09:45'), la(14, '10:30')]);
    expect(stretches.find((s) => s.kind === 'time_off')).toEqual({
      kind: 'time_off',
      start_at: la(15, '00:00').toISOString(),
      end_at: la(16, '00:00').toISOString(),
      note: 'Family',
    });
  });

  it('a second coach reads the own calendar and nothing of the first', async () => {
    add('s1', la(14, '10:00'), { client_id: null });
    const r = await calendar(WEEK, 'coach-2');
    expect([r.status, ids(r), at(r, la(14, '10:00'))]).toEqual([200, [], 'open']);
    // Not open by the first coach's kinds either.
    db.sessionTypes = db.sessionTypes.filter((t) => t.coach_id === 'coach-1');
    expect(at(await calendar(WEEK, 'coach-2'), la(14, '10:00'))).toBe('not_bookable');
  });

  it('an owner, a client with and without a plan, and nobody signed in are refused', async () => {
    const owner = await calendar(WEEK, 'owner-1');
    expect([owner.status, owner.body.message]).toEqual([403, NOT_A_COACH]);
    const client = await calendar(WEEK, 'client-1');
    expect([client.status, client.body.message]).toEqual([403, NOT_A_COACH]);
    paid = false;
    expect((await calendar(WEEK, 'client-1')).status).toBe(402);
    expect((await calendar(WEEK, null)).status).toBe(401);
  });

  it('a coach without a profile row reads with the default zone and rules', async () => {
    db.users[0].coach_profile = null;
    const r = await calendar();
    expect(r.body).toMatchObject({
      timezone: 'America/Los_Angeles',
      min_notice_minutes: 5,
      booking_window_days: 120,
      full_days: [],
    });
  });
});

describe('the range', () => {
  const { from, to } = WEEK;
  const plus = (iso: string, ms: number) => new Date(Date.parse(iso) + ms).toISOString();
  it.each<[string, Record<string, string>, string]>([
    ['no from', { to }, NOT_READ],
    ['no to', { from }, NOT_READ],
    ['words that are no time', { from: 'next week', to }, NOT_READ],
    ['words that Date takes for a time', { from: 'week 3', to: 'week 4' }, NOT_READ],
    ['a day without a time', { from: '2026-10-12', to: '2026-10-19' }, NOT_READ],
    ['reversed', { from: to, to: from }, NOT_READ],
    ['empty', { from, to: from }, NOT_READ],
    ['8 days and one minute', { from, to: plus(from, 8 * DAY + MINUTE) }, TOO_LONG],
  ])('%s: 400 INVALID_TIME', async (_name, query, message) => {
    const r = await calendar(query);
    expect([r.status, r.body.code, r.body.message]).toEqual([400, 'INVALID_TIME', message]);
  });

  it('from twice: 400 INVALID_TIME', async () => {
    const r = await get(`/scheduling/coach/calendar?from=${from}&from=${from}&to=${to}`);
    expect([r.status, r.body.code]).toEqual([400, 'INVALID_TIME']);
  });

  it('exactly 8 days, the week of 169 hours and a week long past are taken', async () => {
    for (const query of [
      { from, to: plus(from, 8 * DAY) },
      { from: '2026-10-26T07:00:00.000Z', to: '2026-11-02T08:00:00.000Z' },
      { from: '2024-01-01T08:00:00Z', to: '2024-01-08T00:00:00-08:00' },
    ]) {
      const { status, body } = await calendar(query);
      expect(status).toBe(200);
      expect(body.stretches.pop()?.end_at).toBe(new Date(query.to).toISOString());
    }
  });
});

describe('the sessions of the answer', () => {
  it('those that hold or held time, and no canceled, declined or expired one', async () => {
    const status = ['requested', 'scheduled', 'pending_provider', 'completed', 'no_show'];
    [...status, 'canceled', 'declined', 'expired'].forEach((s, i) =>
      add(s, la(14, `${10 + i}:00`), { status: s }),
    );
    expect(ids(await calendar())).toEqual(status);
  });

  it('every session that overlaps the range, by start and then by id', async () => {
    const day = range(la(14, '09:00'), la(14, '12:00'));
    add('over-the-first-minute', la(14, '08:45'));
    add('ends-at-from', la(14, '08:30'));
    add('over-the-last-minute', la(14, '11:45'));
    add('starts-at-to', la(14, '12:00'));
    add('same-b', la(14, '10:00'), { status: 'completed' });
    add('same-a', la(14, '10:00'), { status: 'no_show' });
    const r = await calendar(day);
    expect(ids(r)).toEqual(['over-the-first-minute', 'same-a', 'same-b', 'over-the-last-minute']);
    expect(at(r, la(14, '09:00'))).toBe('over-the-first-minute');
  });

  it('a request that waits is in, one past its clear time is out and its time is open', async () => {
    const request = (ms: number) => ({
      status: 'requested',
      request_expires_at: new Date(+NOW + ms),
    });
    add('waits', la(16, '10:00'), request(MINUTE));
    add('lapsed', la(16, '11:00'), request(-MINUTE));
    const r = await calendar();
    expect(ids(r)).toEqual(['waits']);
    expect(at(r, la(16, '11:00'))).toBe('open');
  });

  it.each([false, true])(
    'a client who left: not in the answer and the time not open (a lapsed request beside it: %s)',
    async (lapsedBeside) => {
      add('stays', la(15, '10:00'));
      add('left', la(16, '10:00'), { client_id: 'client-2' });
      add('left-request', la(16, '14:00'), { client_id: 'client-2', status: 'requested' });
      if (lapsedBeside) {
        add('lapsed', la(16, '12:00'), {
          status: 'requested',
          request_expires_at: new Date(+NOW - 1),
        });
      }
      const r = await calendar();
      expect(ids(r)).toEqual(['stays']);
      expect([at(r, la(16, '10:00')), at(r, la(16, '14:00'))]).toEqual([
        'not_bookable',
        'not_bookable',
      ]);
      expect(at(r, la(16, '12:00'))).toBe('open');
      expect(JSON.stringify(r.body)).not.toContain('Bo');
    },
  );

  it("a head coach's client who is delegated is in a team coach's answer while on the team", async () => {
    add('delegated', la(15, '10:00'), { client_id: 'client-2' });
    db.subAssignments.push({ ...ON_THE_TEAM, client_id: 'client-2', unassigned_at: null });
    expect(ids(await calendar())).toEqual([]);
    db.teamAssignments.push({ ...ON_THE_TEAM, archived_at: null });
    expect(ids(await calendar())).toEqual(['delegated']);
  });

  it('a session is the same object as in GET /scheduling/sessions', async () => {
    add('s1', la(15, '10:00'), { moved_by_role: 'client', video_url: 'https://example.com/room' });
    const list = await get('/scheduling/sessions');
    expect((await calendar()).body.sessions).toEqual(list.body);
    expect(list.body).toHaveLength(1);
  });

  it('1,000 sessions are one answer; one more is a 400 and never a list that is cut', async () => {
    for (let i = 0; i < 1000; i++) add(`s${i}`, la(14, '10:00'), { status: 'completed' });
    expect(ids(await calendar())).toHaveLength(1000);
    add('one-more', la(14, '10:00'), { status: 'completed' });
    const r = await calendar();
    expect([r.status, r.body.code, r.body.message]).toEqual([400, 'INVALID_TIME', TOO_LONG]);
  });
});

describe('the calendar beside the booking, and its cost', () => {
  it('every start open slots offer lies in an open stretch; what is booked is seen at once', async () => {
    options({ booking_buffer_after_min: 15, booking_daily_max: 2 });
    db.addSessionType({ ...GONE, archived_at: NOW });
    db.addWindow('coach-1', 6, 9 * 60, 17 * 60, GONE.id);
    add('s1', la(15, '10:00'));
    add('s2', la(16, '10:00'));
    const { slots } = await scheduling.getOpenSlots(CLIENT, 'coach-1', {
      ...WEEK,
      session_type_id: 'call',
    });
    const before = await calendar();
    expect(slots.length).toBeGreaterThan(10);
    for (const slot of slots) expect(at(before, new Date(slot.start_at))).toBe('open');
    expect(at(before, la(16, '12:00'))).toBe('open');
    // Hours of an archived kind are no hours.
    expect(at(before, la(17, '10:00'))).toBe('outside_hours');
    add('s3', la(16, '12:00')); // the second on Friday
    const after = await calendar();
    expect([at(after, la(16, '12:00')), at(after, la(16, '14:00'))]).toEqual([
      's3',
      'not_bookable',
    ]);
  });

  it('a full evening before the range counts whole: a start on it opens nothing after midnight', async () => {
    db.addSessionType({ id: 'long', coach_id: 'coach-1', name: 'Long', duration_minutes: 480 });
    db.addWindow('coach-1', 3, 23 * 60, 24 * 60, 'long');
    db.addWindow('coach-1', 4, 0, 7 * 60, 'long');
    const morning = range(la(15, '06:00'), la(15, '08:00'));
    expect(at(await calendar(morning), la(15, '06:00'))).toBe('open');
    options({ booking_daily_max: 1 });
    add('early', la(14, '00:30')); // more than a day before the range
    expect(at(await calendar(morning), la(15, '06:00'))).toBe('not_bookable');
  });

  it('eight reads, the same for 3 and for 120 sessions', async () => {
    db.subAssignments.push({ ...ON_THE_TEAM, client_id: 'client-2', unassigned_at: null });
    db.teamAssignments.push({ ...ON_THE_TEAM, archived_at: null });
    const reads = everyRead();
    for (const count of [3, 120]) {
      for (let i = db.sessions.length; i < count; i++) {
        const start = new Date(+la(12, '00:00') + i * 45 * MINUTE);
        add(`s${i}`, start, { client_id: `client-${1 + (i % 2)}` });
      }
      reads.length = 0;
      expect(ids(await calendar())).toHaveLength(count);
      expect(reads).toHaveLength(8);
    }
  });
});

describe('COACH-MONTH-BE: GET /scheduling/coach/calendar/month', () => {
  const SIX_WEEKS = 'Ask for at most six weeks at a time.';
  /** The whole answer, written out: a field more or less is a change of the phone's contract. */
  type Month = {
    from: string;
    to: string;
    timezone: string;
    generated_at: string;
    sessions: {
      id: string;
      client_id: string | null;
      client_name: string | null;
      start_at: string;
      end_at: string;
      status: string;
      name: string;
      meeting_link_status: string;
      repeats: boolean;
    }[];
    days_off: { date: string; note: string | null }[];
    code?: string;
    message?: string;
  };
  /** Los Angeles in winter (UTC-8). */
  const on = (date: string, time = '00:00') => new Date(`${date}T${time}:00-08:00`);
  // January 2027 as a grid that begins on Mondays: five weeks.
  const JANUARY = range(on('2026-12-28'), on('2027-02-01'));
  async function month(query: Record<string, string> = JANUARY, who?: string | null) {
    const r = await get(`/scheduling/coach/calendar/month?${new URLSearchParams(query)}`, who);
    return { status: r.status, body: r.body as unknown as Month };
  }
  const named = (body: { sessions: { id: string }[] }) => body.sessions.map((s) => s.id);
  const off = (
    date: string,
    kind: 'holiday' | 'block' | 'extra',
    [start_minute, end_minute]: [number, number] | [null, null] = [null, null],
    note: string | null = null,
    coach_id = 'coach-1',
  ) => {
    const row = { coach_id, date, kind, start_minute, end_minute, note };
    db.addOverride(row);
  };

  it.each<[string, string, string, string]>([
    ['42 days, an hour and a minute', '2026-10-26T07:00:00Z', '2026-12-07T08:01:00Z', SIX_WEEKS],
    ['43 days', '2027-01-01T08:00:00Z', '2027-02-13T08:00:00Z', SIX_WEEKS],
    ['from after to', '2027-02-01T08:00:00Z', '2027-01-01T08:00:00Z', NOT_READ],
    ['a date without its offset', '2027-01-01T00:00:00', '2027-02-01T00:00:00', NOT_READ],
    ['a day without a time', '2027-01-01', '2027-02-01', NOT_READ],
    ['no from and no to', '', '', NOT_READ],
  ])('1. %s: 400 INVALID_TIME', async (_name, from, to, message) => {
    const { status, body } = await month({ from, to });
    expect([status, body.code, body.message]).toEqual([400, 'INVALID_TIME', message]);
  });

  it('1. six weeks in which the clocks go back are taken: 42 days and one hour', async () => {
    const query = { from: '2026-10-26T07:00:00.000Z', to: '2026-12-07T08:00:00.000Z' };
    add('last', on('2026-12-06', '23:00'));
    const { status, body } = await month(query);
    expect([status, body.from, body.to, named(body)]).toEqual([
      200,
      query.from,
      query.to,
      ['last'],
    ]);
  });

  it('2, 3. the answer whole: who, when, what and the link sign, and no other field', async () => {
    db.sessionTypes[0].archived_at = NOW;
    const secret = {
      coach_notes_md: 'SECRET notes',
      client_recap_md: 'SECRET recap',
      video_url: 'https://example.com/SECRET',
      video_meeting_id: 'SECRET-meeting',
      calendar_event_id: 'SECRET-event',
      provider_idempotency_key: 'SECRET-key',
      end_reason: 'SECRET reason',
      series_id: 'SECRET-row',
    };
    add('b', on('2027-01-14', '10:00'), { ...secret, title: 'Not this' });
    add('a', on('2027-01-14', '09:00'), { session_type_id: null, title: 'Walk', client_id: null });
    add('c', on('2027-01-15', '09:00'), { status: 'requested' });
    off('2027-01-18', 'holiday', [null, null], 'Family');
    const { status, body } = await month();
    expect(status).toBe(200);
    const call = { client_id: 'client-1', client_name: 'Ana', name: 'Call' };
    const times = (date: string, start: string, end: string) => ({
      start_at: on(date, start).toISOString(),
      end_at: on(date, end).toISOString(),
    });
    expect(body).toEqual({
      ...JANUARY,
      timezone: 'America/Los_Angeles',
      generated_at: NOW.toISOString(),
      sessions: [
        {
          id: 'a',
          client_id: null,
          client_name: null,
          ...times('2027-01-14', '09:00', '09:30'),
          status: 'scheduled',
          name: 'Walk',
          meeting_link_status: 'pending',
          repeats: false,
        },
        {
          id: 'b',
          ...call,
          ...times('2027-01-14', '10:00', '10:30'),
          status: 'scheduled',
          meeting_link_status: 'ready',
          repeats: true,
        },
        {
          id: 'c',
          ...call,
          ...times('2027-01-15', '09:00', '09:30'),
          status: 'requested',
          meeting_link_status: 'awaiting_approval',
          repeats: false,
        },
      ],
      days_off: [{ date: '2027-01-18', note: 'Family' }],
    });
    expect(JSON.stringify(body)).not.toContain('SECRET');
  });

  it('4. whole days off, each once and in order, as the week draws them', async () => {
    const ALL_DAY: [number, number] = [0, 24 * 60];
    const MORNING: [number, number] = [9 * 60, 12 * 60];
    off('2027-01-29', 'holiday', [null, null], 'Skiing');
    off('2027-01-04', 'block');
    off('2027-01-12', 'block', ALL_DAY, 'Written as 0:00 to 24:00');
    off('2027-01-12', 'block', MORNING, 'A part of it');
    off('2027-01-12', 'extra', MORNING);
    off('2027-01-13', 'block', MORNING, 'Some hours');
    off('2027-01-14', 'extra', MORNING);
    off('2027-01-15', 'holiday', [null, null], 'Opened again');
    off('2027-01-15', 'extra', MORNING);
    off('2027-01-20', 'holiday');
    off('2027-01-20', 'block', [null, null], 'Two rows, one day');
    off('2027-01-21', 'holiday', [null, null], '');
    off('2027-01-22', 'holiday', [null, null], 'Of another coach', 'coach-2');
    // The day before the grid, its first and last day, and the day after it.
    for (const date of ['2026-12-27', '2026-12-28', '2027-01-31', '2027-02-01']) {
      off(date, 'holiday', [null, null], date);
    }
    const { body } = await month();
    expect(body.days_off).toEqual([
      { date: '2026-12-28', note: '2026-12-28' },
      { date: '2027-01-04', note: null },
      { date: '2027-01-12', note: 'Written as 0:00 to 24:00' },
      { date: '2027-01-20', note: 'Two rows, one day' },
      { date: '2027-01-21', note: null },
      { date: '2027-01-29', note: 'Skiing' },
      { date: '2027-01-31', note: '2027-01-31' },
    ]);
    // Day by day the week says the same: time off from midnight to midnight, or not.
    for (let i = 0; i < 35; i++) {
      const start = new Date(+on('2026-12-28') + i * DAY);
      const { stretches } = (await calendar(range(start, new Date(+start + DAY)))).body;
      const date = start.toISOString().slice(0, 10);
      const day = body.days_off.find((d) => d.date === date);
      expect([date, stretches.every((s) => s.kind === 'time_off')]).toEqual([date, !!day]);
      if (day) expect(stretches.some((s) => s.note === day.note)).toBe(true);
    }
  });

  it("4. the days are the coach's own: New York, the grid in which the clocks go back", async () => {
    options({ timezone: 'America/New_York' });
    for (const date of ['2027-10-31', '2027-11-01', '2027-11-07', '2027-12-05', '2027-12-06']) {
      off(date, 'holiday');
    }
    const query = { from: '2027-11-01T04:00:00.000Z', to: '2027-12-06T05:00:00.000Z' };
    const { body } = await month(query);
    expect(body.timezone).toBe('America/New_York');
    expect(body.days_off.map((d) => d.date)).toEqual(['2027-11-01', '2027-11-07', '2027-12-05']);
  });

  it('5. the month names exactly the sessions its weeks name', async () => {
    const inIt = ['requested', 'scheduled', 'pending_provider', 'completed', 'no_show'];
    [...inIt, 'canceled', 'declined', 'expired'].forEach((status, i) =>
      add(status, on(`2027-01-0${i + 1}`, '10:00'), { status }),
    );
    add('left', on('2027-01-12', '10:00'), { client_id: 'client-2' });
    add('left-asks', on('2027-01-12', '11:00'), { client_id: 'client-2', status: 'requested' });
    const asks = (ms: number) => ({
      status: 'requested',
      request_expires_at: new Date(+NOW + ms),
    });
    add('waits', on('2027-01-13', '10:00'), asks(MINUTE));
    add('lapsed', on('2027-01-13', '11:00'), asks(-MINUTE));
    add('nobody', on('2027-01-14', '10:00'), { client_id: null });
    db.addUser({ id: 'client-3', name: 'Cy', role: 'student', coach_id: 'coach-2' });
    db.subAssignments.push({ ...ON_THE_TEAM, client_id: 'client-3', unassigned_at: null });
    db.teamAssignments.push({ ...ON_THE_TEAM, archived_at: null });
    add('of-the-team', on('2027-01-15', '10:00'), { client_id: 'client-3' });
    add('of-another-coach', on('2027-01-15', '11:00'), { coach_id: 'coach-2' });
    add('over-from', on('2026-12-27', '23:45'));
    add('ends-at-from', on('2026-12-27', '23:30'));
    add('over-midnight', on('2027-01-17', '23:45')); // from one week into the next
    add('over-to', on('2027-01-31', '23:45'));
    add('starts-at-to', on('2027-02-01'));

    const weeks = new Set<string>();
    for (let i = 0; i < 5; i++) {
      const monday = new Date(+on('2026-12-28') + i * 7 * DAY);
      for (const id of ids(await calendar(range(monday, new Date(+monday + 7 * DAY))))) {
        weeks.add(id);
      }
    }
    const { body } = await month();
    expect(named(body)).toEqual([...weeks]);
    expect(named(body)).toEqual([
      'over-from',
      ...inIt,
      ...['waits', 'nobody', 'of-the-team', 'over-midnight', 'over-to'],
    ]);
  });

  it('6. five reads, the same for 3 and for 180 sessions, and the sessions by the index', async () => {
    db.subAssignments.push({ ...ON_THE_TEAM, client_id: 'client-2', unassigned_at: null });
    db.teamAssignments.push({ ...ON_THE_TEAM, archived_at: null });
    const reads = everyRead();
    for (const count of [3, 180]) {
      for (let i = db.sessions.length; i < count; i++) {
        const start = new Date(+on('2027-01-01') + i * 240 * MINUTE);
        add(`s${i}`, start, { client_id: `client-${1 + (i % 2)}` });
      }
      reads.length = 0;
      expect(named((await month()).body)).toHaveLength(count);
      expect(reads).toHaveLength(5);
      // Without a lower bound on start_at the read walks through every session the coach ever had.
      expect(reads).toContainEqual(
        expect.objectContaining({
          where: expect.objectContaining({
            start_at: { gte: on('2026-12-27'), lt: on('2027-02-01') },
          }),
        }),
      );
    }
  });

  it('6. 2,000 sessions are one answer; one more is a 400 and never a list that is cut', async () => {
    for (let i = 0; i < 2000; i++) add(`s${i}`, on('2027-01-14', '10:00'), { status: 'completed' });
    expect(named((await month()).body)).toHaveLength(2000);
    add('one-more', on('2027-01-14', '10:00'), { status: 'completed' });
    const { status, body } = await month();
    expect([status, body.code, body.message]).toEqual([400, 'INVALID_TIME', SIX_WEEKS]);
  });

  it("7. everybody else is refused as at the week's route, before the range is read", async () => {
    const bad = { from: 'x', to: 'y' };
    for (const [who, status, message] of [
      ['owner-1', 403, NOT_A_COACH],
      ['client-1', 403, NOT_A_COACH],
      [null, 401, undefined],
    ] as const) {
      const [week, mine] = [await calendar(bad, who), await month(bad, who)];
      expect(mine).toEqual(week);
      expect(mine.status).toBe(status);
      if (message) expect(mine.body.message).toBe(message);
    }
    paid = false;
    expect((await month(JANUARY, 'client-1')).status).toBe(402);
  });

  it('acceptance 1. 118 sessions in January and a day off on the 18th: one answer names all', async () => {
    for (let i = 0; i < 118; i++) {
      const start = new Date(+on('2027-01-01', '06:00') + i * 360 * MINUTE);
      add(`s${i}`, start, i % 2 ? {} : { status: 'completed' });
    }
    off('2027-01-18', 'holiday', [null, null], 'Skiing');
    const { body } = await month();
    expect(body.sessions).toHaveLength(118);
    for (const s of body.sessions) expect(s).toMatchObject({ client_name: 'Ana', name: 'Call' });
    expect(body.days_off).toEqual([{ date: '2027-01-18', note: 'Skiing' }]);
  });

  it('acceptance 2 and 3. who left last week is not in it; a request is, until it runs out', async () => {
    db.addUser({ id: 'jordan', name: 'Jordan', role: 'student', coach_id: 'coach-1' });
    add('coming', on('2027-01-14', '10:00'), { client_id: 'jordan' });
    const asked = add('asked', on('2027-01-15', '10:00'), {
      client_id: 'jordan',
      status: 'requested',
      request_expires_at: new Date(+NOW + DAY),
    });
    const before = (await month()).body.sessions;
    expect(before.map((s) => [s.id, s.status])).toEqual([
      ['coming', 'scheduled'],
      ['asked', 'requested'],
    ]);
    asked.request_expires_at = new Date(+NOW - DAY);
    expect(named((await month()).body)).toEqual(['coming']);
    Object.assign(db.users.find((u) => u.id === 'jordan') ?? {}, { coach_id: 'coach-2' });
    expect(named((await month()).body)).toEqual([]);
  });

  it('acceptance 4. another coach reads only the own sessions and days off of the same month', async () => {
    add('mine', on('2027-01-14', '10:00'));
    add('theirs', on('2027-01-14', '10:00'), { coach_id: 'coach-2', client_id: 'client-2' });
    off('2027-01-18', 'holiday', [null, null], 'Skiing');
    const { body } = await month(JANUARY, 'coach-2');
    expect([named(body), body.days_off]).toEqual([['theirs'], []]);
    expect(JSON.stringify(body)).not.toMatch(/Ana|Skiing/);
  });
});
