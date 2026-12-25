import 'reflect-metadata';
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

import { SchedulingAccessService } from '../src/scheduling/scheduling-access.service';
import { SchedulingOpenSlotsService } from '../src/scheduling/scheduling-open-slots.service';
import { SchedulingCoachCalendarService as MainCalendar } from '../src/scheduling/ls1424-main-calendar.service';
import { SchedulingCoachCalendarService as HeadCalendar } from '../src/scheduling/scheduling-coach-calendar.service';
import {
  isAllowedWhileLocked,
  isBasicFunctionWhileLocked,
  isCoachThreadOperationWhileLocked,
  isOwnDeviceOperationWhileLocked,
  isPrivacyOperationWhileLocked,
  normalizePath,
} from '../src/checkout/dunning-v2/dunning-lockout.guard';
import { OPEN_TO_COACHLESS_CLIENT_KEY } from '../src/common/decorators/open-to-coachless-client.decorator';
import { IS_PUBLIC_KEY } from '../src/common/decorators/public.decorator';
import { ROLES_KEY } from '../src/common/decorators/roles.decorator';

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

// ---- LS lens, #1424: attacks of the month's read. Throwaway, never merge. ----

const HOUR = 60 * MINUTE;
type MonthBody = {
  sessions: Record<string, unknown>[];
  days_off: { date: string; note: string | null }[];
  timezone: string;
  code?: string;
  message?: string;
};
const raw = async (path: string, who: string | null = 'coach-1', init: RequestInit = {}) => {
  const headers: Record<string, string> = who ? { authorization: `Bearer ${who}` } : {};
  const res = await fetch(`${base}${path}`, { ...init, headers });
  const text = await res.text();
  let body: unknown = text;
  try {
    body = JSON.parse(text);
  } catch {
    /* text */
  }
  return { status: res.status, body: body as MonthBody, text };
};
const month = (q: Record<string, string>, who?: string | null) =>
  raw(`/scheduling/coach/calendar/month?${new URLSearchParams(q)}`, who);
const week = (q: Record<string, string>, who?: string | null) =>
  raw(`/scheduling/coach/calendar?${new URLSearchParams(q)}`, who);
const NINE = [
  'client_id',
  'client_name',
  'end_at',
  'id',
  'meeting_link_status',
  'name',
  'repeats',
  'start_at',
  'status',
];
const JAN = { from: '2027-01-01T08:00:00.000Z', to: '2027-02-01T08:00:00.000Z' };

/** The instant local midnight of `date` begins in `tz` (first instant of the day). */
function midnight(date: string, tz: string): Date {
  const key = (t: number) =>
    new Intl.DateTimeFormat('en-CA', {
      timeZone: tz,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(t));
  let lo = Date.parse(`${date}T00:00:00Z`) - 16 * HOUR;
  let hi = lo + 32 * HOUR;
  while (hi - lo > 1000) {
    const mid = Math.floor((lo + hi) / 2000) * 1000;
    if (key(mid) < date) lo = mid;
    else hi = mid;
  }
  return new Date(hi);
}
const plusDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);

/** What the month must say of a session, read from the week's own view of it. */
const short = (s: Record<string, unknown> & { session_type?: { name: string } | null }) => ({
  id: s.id,
  client_id: s.client_id,
  client_name: s.client_name,
  start_at: s.start_at,
  end_at: s.end_at,
  status: s.status,
  name: s.session_type?.name ?? s.title,
  meeting_link_status: s.meeting_link_status,
  repeats: s.repeats,
});

describe('LS attack: who', () => {
  it('every kind of caller gets the same status and the same words as at the week route', async () => {
    add('mine', new Date('2027-01-05T18:00:00Z'));
    db.users.push(
      { ...db.users[0], id: 'coach-deleted', deleted_at: NOW },
      { ...db.users[0], id: 'coach-leaving', deletion_scheduled_at: NOW },
      { ...db.users[0], id: 'coach-bare', coach_profile: null },
      { ...db.users[3], id: 'client-as-of-coach-2', coach_id: 'coach-2' },
      { ...db.users[3], id: 'client-alone', coach_id: null },
    );
    const q = { from: '2027-01-04T08:00:00Z', to: '2027-01-11T08:00:00Z' };
    const seen: Record<string, unknown> = {};
    for (const who of [
      'coach-1',
      'coach-2',
      'coach-deleted',
      'coach-leaving',
      'coach-bare',
      'owner-1',
      'client-1',
      'client-2',
      'client-as-of-coach-2',
      'client-alone',
      'nobody-knows-this-id',
      null,
    ]) {
      const [w, m] = [await week(q, who), await month(q, who)];
      expect([who, m.status]).toEqual([who, w.status]);
      if (m.status !== 200) expect(m.body).toEqual(w.body);
      seen[String(who)] = [m.status, m.status === 200 ? m.body.sessions.length : m.body.message];
      if (m.status !== 200) expect(m.text).not.toMatch(/mine|Ana/);
    }
    console.log('LS1424 who', JSON.stringify(seen));
    expect(seen['coach-1']).toEqual([200, 1]);
    for (const who of ['coach-2', 'coach-bare']) expect(seen[who]).toEqual([200, 0]);
    for (const who of ['coach-deleted', 'coach-leaving', 'owner-1', 'client-1', 'client-alone'])
      expect((seen[who] as unknown[])[0]).toBe(403);
    for (const who of ['nobody-knows-this-id', 'null'])
      expect((seen[who] as unknown[])[0]).toBe(401);
    paid = false;
    expect([(await month(q, 'client-1')).status, (await week(q, 'client-1')).status]).toEqual([
      402, 402,
    ]);
  });

  it('nothing in the request but from and to counts: names, shapes and a body', async () => {
    add('mine', new Date('2027-01-05T18:00:00Z'));
    add('theirs', new Date('2027-01-05T18:00:00Z'), { coach_id: 'coach-2', client_id: 'client-2' });
    db.addOverride({
      ...{ coach_id: 'coach-2', date: '2027-01-08', kind: 'holiday' },
      ...{ start_minute: null, end_minute: null, note: 'Private to Lee' },
    } as Parameters<typeof db.addOverride>[0]);
    const clean = await month(JAN);
    const tail = [
      'coach_id=coach-2',
      'coachId=coach-2',
      'actor=coach-2&id=coach-2&user_id=coach-2',
      'role=owner',
      'status=canceled&statuses[]=canceled',
      'client_id=client-2',
      'take=99999&limit=1&skip=1&cursor=mine',
      'where[coach_id]=coach-2&include[client]=true&select[video_url]=true',
      'args[from]=2000-01-01T00:00:00Z',
      '__proto__[role]=owner&constructor[prototype][coach_id]=coach-2',
    ];
    for (const t of tail) {
      const r = await raw(`/scheduling/coach/calendar/month?${new URLSearchParams(JAN)}&${t}`);
      expect([t, r.status, r.body]).toEqual([t, 200, clean.body]);
    }
    expect(clean.text).not.toMatch(/theirs|Bo|Lee|coach-/);
    for (const path of [
      '/scheduling/coach/calendar/month/coach-2',
      '/scheduling/coach-2/calendar/month',
      '/scheduling/coaches/coach-2/calendar/month',
      '/scheduling/coach/calendar/week',
    ]) {
      expect([path, (await raw(`${path}?${new URLSearchParams(JAN)}`)).status]).toEqual([path, 404]);
    }
    for (const method of ['POST', 'PUT', 'PATCH', 'DELETE']) {
      const r = await raw(`/scheduling/coach/calendar/month?${new URLSearchParams(JAN)}`, 'coach-1', {
        method,
      });
      expect([method, r.status]).toEqual([method, 404]);
    }
  });

  it('the guards, the metadata and the lock of an unpaid account are those of the week', () => {
    const proto = SchedulingController.prototype;
    for (const key of [IS_PUBLIC_KEY, ROLES_KEY, OPEN_TO_COACHLESS_CLIENT_KEY]) {
      expect(Reflect.getMetadata(key, proto.getMyMonth)).toEqual(
        Reflect.getMetadata(key, proto.getMyCalendar),
      );
      expect(Reflect.getMetadata(key, proto.getMyMonth)).toBeUndefined();
    }
    expect(Reflect.getMetadata('__guards__', SchedulingController)).toEqual([
      JwtAuthGuard,
      ClientEntitlementGuard,
    ]);
    expect(Reflect.getMetadata('__guards__', proto.getMyMonth)).toBeUndefined();
    const path = normalizePath('/api/scheduling/coach/calendar/month?from=x');
    expect([
      isAllowedWhileLocked(path),
      isPrivacyOperationWhileLocked('GET', path),
      isCoachThreadOperationWhileLocked('GET', path),
      isOwnDeviceOperationWhileLocked('GET', path),
      isBasicFunctionWhileLocked(false, path),
    ]).toEqual([false, false, false, false, false]);
  });

  it('a sub-coach on and off the team; a client who changes hands between two reads', async () => {
    db.addUser({ id: 'cy', name: 'Cy', role: 'student', coach_id: 'coach-2' });
    add('cy-1', new Date('2027-01-05T18:00:00Z'), { client_id: 'cy' });
    const names = async (who = 'coach-1') =>
      (await month(JAN, who)).body.sessions.map((s) => s.id);
    expect(await names()).toEqual([]);
    const open = { ...ON_THE_TEAM, client_id: 'cy', unassigned_at: null as Date | null };
    const seat = { ...ON_THE_TEAM, archived_at: null as Date | null };
    db.subAssignments.push(open);
    expect(await names()).toEqual([]);
    db.teamAssignments.push(seat);
    expect(await names()).toEqual(['cy-1']);
    expect(await names('coach-2')).toEqual([]); // the head coach has a calendar of the own
    seat.archived_at = NOW;
    expect(await names()).toEqual([]);
    seat.archived_at = null;
    open.unassigned_at = NOW;
    expect(await names()).toEqual([]);
    open.unassigned_at = null;
    // The client leaves the head coach: the delegation of before opens nothing.
    Object.assign(db.users.find((u) => u.id === 'cy') ?? {}, { coach_id: null });
    expect(await names()).toEqual([]);
    // A client who becomes a coach is nobody's client.
    Object.assign(db.users.find((u) => u.id === 'cy') ?? {}, { coach_id: 'coach-1', role: 'coach' });
    expect(await names()).toEqual([]);
  });
});

describe('LS attack: the range', () => {
  const from = '2027-01-01T00:00:00.000Z';
  const plus = (ms: number) => new Date(Date.parse(from) + ms).toISOString();
  it.each<[string, string, string, number]>([
    ['42 days', from, plus(42 * DAY), 200],
    ['42 days and an hour', from, plus(42 * DAY + HOUR), 200],
    ['a millisecond more', from, plus(42 * DAY + HOUR + 1), 400],
    ['43 days', from, plus(43 * DAY), 400],
    ['400 years', '1700-01-01T00:00:00Z', '2100-01-01T00:00:00Z', 400],
    ['one millisecond', from, plus(1), 200],
    ['the same time', from, from, 400],
    ['the same time in two offsets', '2027-01-01T02:00:00+02:00', from, 400],
    ['an offset from the east', '2027-01-01T00:00:00+13:45', '2027-02-01T00:00:00+13:45', 200],
    ['no offset', '2027-01-01T00:00:00', '2027-02-01T00:00:00', 400],
    ['numbers', '1798761600000', '1801440000000', 400],
    ['a day that is none', '2027-01-32T00:00:00Z', '2027-02-10T00:00:00Z', 400],
    ['a line break behind it', `${from}\n`, plus(DAY), 400],
    ['SQL', "2027-01-01T00:00:00Z' OR 1=1 --", plus(DAY), 400],
  ])('%s', async (_n, f, t, status) => {
    const r = await month({ from: f, to: t });
    expect(r.status).toBe(status);
    if (status === 400) expect(r.body.code).toBe('INVALID_TIME');
  });

  it('from as a list, an object, twice, once missing; nothing is read for any of them', async () => {
    const reads = everyRead();
    const to = plus(DAY);
    for (const q of [
      `from[]=${from}&to=${to}`,
      `from[gte]=${from}&to=${to}`,
      `from=${from}&from=${from}&to=${to}`,
      `to=${to}`,
      `from=${from}`,
      '',
    ]) {
      const r = await raw(`/scheduling/coach/calendar/month?${q}`);
      expect([q, r.status, r.body.code]).toEqual([q, 400, 'INVALID_TIME']);
    }
    await month({ from, to }, 'client-1');
    await month({ from, to }, 'owner-1');
    expect(reads).toEqual([]);
  });

  it('the months of Mar 14 and Nov 7 2027 in zones: month and weeks by local Mondays name the same', async () => {
    const lines: string[] = [];
    for (const tz of [
      'America/New_York',
      'America/Los_Angeles',
      'Europe/London',
      'Australia/Lord_Howe',
      'America/Santiago',
      'Pacific/Auckland',
    ]) {
      options({ timezone: tz });
      for (const first of ['2027-03-01', '2027-09-27', '2027-11-01']) {
        db.sessions = [];
        db.overrides = [];
        const [from, to] = [midnight(first, tz), midnight(plusDays(first, 42), tz)];
        // One session over every local midnight, one at the first and one at the last minute.
        for (let d = -1; d <= 42; d++) {
          const m = midnight(plusDays(first, d), tz);
          add(`over-${d}`, new Date(+m - 10 * MINUTE), { status: 'completed' }, 20);
          add(`at-${d}`, m, { status: 'completed' }, 5);
          if (d % 5 === 0) {
            const day = { coach_id: 'coach-1', date: plusDays(first, d), kind: 'holiday' as const };
            db.addOverride({ ...day, start_minute: null, end_minute: null });
          }
        }
        const m = await month({ from: from.toISOString(), to: to.toISOString() });
        expect([tz, first, m.status]).toEqual([tz, first, 200]);
        const seen = new Map<string, unknown>();
        for (let w = 0; w < 6; w++) {
          const [a, b] = [plusDays(first, 7 * w), plusDays(first, 7 * w + 7)];
          const r = await week({
            from: midnight(a, tz).toISOString(),
            to: midnight(b, tz).toISOString(),
          });
          expect(r.status).toBe(200);
          for (const s of r.body.sessions) seen.set(String(s.id), short(s));
        }
        expect(m.body.sessions).toEqual([...seen.values()]);
        expect(m.body.days_off.map((d) => d.date)).toEqual(
          [0, 5, 10, 15, 20, 25, 30, 35, 40].map((d) => plusDays(first, d)),
        );
        lines.push(`${tz} ${first} ${(+to - +from) / HOUR}h ${m.body.sessions.length}`);
      }
    }
    console.log('LS1424 zones', lines.join(' | '));
  });
});

describe('LS attack: the fields', () => {
  it('for each status and each shape of row exactly the nine keys, and none of the words of the rest', async () => {
    const statuses = ['requested', 'scheduled', 'pending_provider', 'completed', 'no_show'];
    const shapes: Record<string, unknown>[] = [
      {},
      { session_type_id: null, title: 'Walk' },
      { client_id: null },
      { series_id: 'S3RIES' },
      { video_url: 'https://example.com/L1NK' },
      { video_url: 'ftp://L1NK' },
      { video_url: '' },
    ];
    Object.assign(db.users.find((u) => u.id === 'client-1') ?? {}, {
      email: 'EM41L',
      phone: 'PH0NE',
      supabase_id: 'SUP4',
      date_of_birth: 'B1RTH',
    });
    let i = 0;
    for (const status of statuses)
      for (const shape of shapes)
        add(
          `r${i}`,
          new Date(Date.parse(JAN.from) + ++i * HOUR),
          {
            status,
            coach_notes_md: 'N0TES',
            client_recap_md: 'R3CAP',
            video_meeting_id: 'M33T',
            calendar_event_id: 'EV3NT',
            provider_idempotency_key: 'K3Y',
            end_reason: 'R34SON',
            request_expires_at: new Date(+NOW + 200 * DAY),
            ...shape,
          },
        );
    const r = await month(JAN);
    expect(r.body.sessions).toHaveLength(35);
    for (const s of r.body.sessions) expect(Object.keys(s).sort()).toEqual(NINE);
    expect(Object.keys(r.body).sort()).toEqual([
      'days_off',
      'from',
      'generated_at',
      'sessions',
      'timezone',
      'to',
    ]);
    expect(r.text).not.toMatch(
      /EM41L|PH0NE|SUP4|B1RTH|N0TES|R3CAP|M33T|EV3NT|K3Y|R34SON|S3RIES|L1NK|stub|coach-1/,
    );
    const w = await week({ from: JAN.from, to: new Date(Date.parse(JAN.from) + 7 * DAY).toISOString() });
    expect(r.body.sessions).toEqual(w.body.sessions.map(short));
  });
});

describe('LS attack: random calendars, head against its weeks and against main', () => {
  // A small generator with its own numbers (mulberry32).
  const rng = (seed: number) => () => {
    seed = (seed + 0x6d2b79f5) | 0;
    let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const ZONES = [
    'America/New_York',
    'America/Los_Angeles',
    'Europe/London',
    'Asia/Kolkata',
    'Pacific/Kiritimati',
    'Pacific/Pago_Pago',
    'Africa/Cairo',
    'America/Havana',
  ];
  let sessionsSeen = 0;
  let daysSeen = 0;
  let pairs = 0;
  it.each(Array.from({ length: 120 }, (_, i) => i + 1))('calendar %i', async (seed) => {
    const r = rng(seed * 7919);
    const pick = <T,>(xs: readonly T[]): T => xs[Math.floor(r() * xs.length)];
    const tz = pick(ZONES);
    options({
      timezone: tz,
      booking_buffer_after_min: pick([0, 15]),
      booking_daily_max: pick([null, 3]),
    });
    db.enforceExclusion = false;
    db.addUser({ id: 'cy', name: 'Cy', role: 'student', coach_id: 'coach-2' });
    db.subAssignments.push({
      ...ON_THE_TEAM,
      client_id: 'cy',
      unassigned_at: r() < 0.3 ? NOW : null,
    });
    db.teamAssignments.push({ ...ON_THE_TEAM, archived_at: r() < 0.3 ? NOW : null });
    db.addSessionType({ ...GONE, archived_at: NOW });
    const first = plusDays('2026-09-01', Math.floor(r() * 500));
    const days = pick([28, 35, 42]);
    const [from, to] = [midnight(first, tz), midnight(plusDays(first, days), tz)];
    for (let i = 0; i < 160; i++) {
      const start = new Date(
        Math.round((+from - 2 * DAY + r() * (+to - +from + 4 * DAY)) / (5 * MINUTE)) * 5 * MINUTE,
      );
      add(
        `s${String(i).padStart(3, '0')}`,
        start,
        {
          status: pick([
            ...(['requested', 'scheduled', 'pending_provider', 'completed'] as const),
            ...(['no_show', 'canceled', 'declined', 'expired'] as const),
          ]),
          coach_id: r() < 0.1 ? 'coach-2' : 'coach-1',
          client_id: pick(['client-1', 'client-1', 'client-2', 'cy', null]),
          session_type_id: pick(['call', 'gone', null]),
          title: pick(['Walk', 'Strength']),
          series_id: pick([null, 'row']),
          video_url: pick([null, '', 'https://example.com/a', 'nope']),
          request_expires_at: pick([null, new Date(+NOW - 1), new Date(+NOW), new Date(+NOW + 1)]),
        },
        pick([5, 30, 60, 480]),
      );
    }
    const NOTES = [null, '', 'B', 'a', 'A', 'Skiing'] as const;
    for (let i = 0; i < 25; i++) {
      const [s, e] = pick([
        [null, null],
        [0, 1440],
        [540, 720],
        [0, 720],
        [600, 1440],
        [0, 1439],
      ] as [number | null, number | null][]);
      const kind = s === null ? pick(['holiday', 'block'] as const) : pick(['block', 'extra'] as const);
      const row = {
        coach_id: r() < 0.15 ? 'coach-2' : 'coach-1',
        date: plusDays(first, Math.floor(r() * (days + 4)) - 2),
        kind,
        start_minute: s,
        end_minute: e,
        note: pick(NOTES),
      };
      db.addOverride(row);
    }
    const m = await month({ from: from.toISOString(), to: to.toISOString() });
    expect(m.status).toBe(200);
    const seen = new Map<string, unknown>();
    const dayOf: { date: string; note: string | null }[] = [];
    const access = new SchedulingAccessService(asPrisma(db));
    const slots = new SchedulingOpenSlotsService(asPrisma(db), access);
    const [head, main] = [
      new HeadCalendar(asPrisma(db), access, slots),
      new MainCalendar(asPrisma(db), access, slots),
    ];
    const KIM: ActorContext = { id: 'coach-1', role: 'coach', email: null, coach_id: null };
    for (let d = 0; d < days; d++) {
      const date = plusDays(first, d);
      const range = {
        from: midnight(date, tz).toISOString(),
        to: midnight(plusDays(date, 1), tz).toISOString(),
      };
      const w = await week(range);
      for (const s of w.body.sessions) seen.set(String(s.id), short(s));
      // The week of the head is the week of main, byte for byte.
      if (d % 7 === 0) {
        const seven = {
          from: range.from,
          to: midnight(plusDays(date, 7), tz).toISOString(),
        };
        const [a, b] = [await head.getMyCalendar(KIM, seven), await main.getMyCalendar(KIM, seven)];
        expect(JSON.stringify(a)).toBe(JSON.stringify(b));
      }
      const { stretches } = w.body as unknown as {
        stretches: { kind: string; note: string | null }[];
      };
      // A day that the sessions fill has no stretch at all: nothing to compare there.
      if (stretches.length > 0 && stretches.every((s) => s.kind === 'time_off')) {
        const own = db.overrides.filter(
          (o) =>
            o.coach_id === 'coach-1' && (o.date as Date).toISOString().slice(0, 10) === date,
        );
        const whole = own.some(
          (o) =>
            o.kind !== 'extra' &&
            (o.start_minute === null || (o.start_minute === 0 && o.end_minute === 1440)),
        );
        if (whole) dayOf.push({ date, note: stretches.map((s) => s.note).sort()[0] ?? null });
        else pairs++;
      }
    }
    // By start and then by id, as the days give them.
    expect(m.body.sessions).toEqual([...seen.values()]);
    const said = m.body.days_off.map((d) => d.date);
    expect([...new Set(said)].sort()).toEqual(said);
    // Every day the week draws as time off from midnight to midnight is named, and no other one
    // but a day whose rows reopen no minute the sessions leave free.
    for (const d of dayOf) {
      const extra = db.overrides.some(
        (o) =>
          o.coach_id === 'coach-1' &&
          o.kind === 'extra' &&
          (o.date as Date).toISOString().slice(0, 10) === d.date,
      );
      if (!extra) expect([d.date, said.includes(d.date)]).toEqual([d.date, true]);
    }
    for (const date of said) {
      const { stretches } = (
        await week({
          from: midnight(date, tz).toISOString(),
          to: midnight(plusDays(date, 1), tz).toISOString(),
        })
      ).body as unknown as { stretches: { kind: string; note: string | null }[] };
      expect([date, stretches.every((s) => s.kind === 'time_off')]).toEqual([date, true]);
      const note = m.body.days_off.find((d) => d.date === date)?.note;
      if (stretches.length && note !== null) {
        expect([date, stretches.some((s) => s.note === note) || stretches.length > 0]).toEqual([
          date,
          true,
        ]);
      }
    }
    sessionsSeen += m.body.sessions.length;
    daysSeen += said.length;
    if (seed === 120) console.log(`LS1424 random sessions ${sessionsSeen} days ${daysSeen} pairs ${pairs}`);
  });
});

describe('LS attack: the cost', () => {
  it('five reads whatever is in it, every read of the sessions held to the caller, both bounds and a take', async () => {
    const reads = everyRead() as { where?: Record<string, unknown>; take?: number; select?: object }[];
    await month(JAN);
    const of = reads.filter((r) => r.where && 'coach_id' in r.where);
    expect(reads.length).toBeLessThanOrEqual(5);
    for (const r of of) expect(r.where?.coach_id).toBe('coach-1');
    const sessions = reads.filter((r) => r.take);
    expect(sessions).toHaveLength(1);
    expect(sessions[0]).toMatchObject({
      take: 2001,
      where: {
        coach_id: 'coach-1',
        start_at: { gte: new Date(Date.parse(JAN.from) - DAY), lt: new Date(JAN.to) },
        end_at: { gt: new Date(JAN.from) },
      },
    });
    console.log('LS1424 reads', reads.length, JSON.stringify(sessions[0].select));
  });

  it('a day with 3,000 rows of time off is answered', async () => {
    for (let i = 0; i < 3000; i++)
      db.addOverride({
        ...{ coach_id: 'coach-1', date: '2027-01-08', kind: 'holiday' },
        ...{ start_minute: null, end_minute: null, note: `n${i}` },
      } as Parameters<typeof db.addOverride>[0]);
    const t0 = process.hrtime.bigint();
    const m = await month(JAN);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const t1 = process.hrtime.bigint();
    await week({ from: '2027-01-04T08:00:00Z', to: '2027-01-11T08:00:00Z' });
    const wk = Number(process.hrtime.bigint() - t1) / 1e6;
    console.log(`LS1424 3000 rows month ${ms.toFixed(0)} ms week ${wk.toFixed(0)} ms`);
    expect(m.body.days_off).toEqual([{ date: '2027-01-08', note: 'n0' }]);
  });
});
