/** LS lens, own attack on growth-project-backend#1384: over real HTTP, the real controller, pipe and filter. */
import 'reflect-metadata';
import type { AddressInfo } from 'net';
import { type ExecutionContext, type INestApplication, Logger, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AuditService } from '../src/audit/audit.service';
import { JwtAuthGuard } from '../src/auth/auth.guard';
import { CacheControlInterceptor } from '../src/common/cache-control.interceptor';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { HttpExceptionFilter } from '../src/filters/http-exception.filter';
import { BookingEmitter } from '../src/notifications/emitters/booking.emitter';
import { NotificationsService } from '../src/notifications/notifications.service';
import { GoogleCalendarAdapter } from '../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../src/scheduling/providers/zoom-video.adapter';
import { SchedulingController } from '../src/scheduling/scheduling.controller';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { QUEUED } from './utils/booking-push-fake';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';

const NOW = new Date('2026-10-05T15:00:00.000Z'); // Monday 08:00 in Los Angeles
const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const [KIM, NOA, LEE, OWN] = [id(1), id(2), id(3), id(4)];
const [ANA, BEN, ZED, SOL, DEE] = [id(11), id(12), id(13), id(14), id(15)];
const kinds = (n: number) => ({ ask: id(n * 100 + 1), now: id(n * 100 + 2), hello: id(n * 100 + 3), old: id(n * 100 + 4) });
const K = kinds(1);
const N = kinds(2);
const L = kinds(3);
const O = kinds(4);
const at = (day: number, hhmm: string) => {
  const [h, m] = hhmm.split(':').map(Number);
  return new Date(Date.UTC(2026, 9, day, h + 7, m)).toISOString();
};
const plus = (iso: string, min: number) => new Date(Date.parse(iso) + min * 60_000).toISOString();
const row = (blocker_id: string, blocked_id: string) => ({ blocker_id, blocked_id });
const WAYS = [
  ['coach blocked', [row(KIM, ANA)]],
  ['client blocked', [row(ANA, KIM)]],
  ['both', [row(KIM, ANA), row(ANA, KIM)]],
] as const;
const MSG = "That time is outside your coach's open hours for this type. Pick one of the times shown.";

type Reply = { status: number; headers: Record<string, string>; text: string; body: any };

async function world() {
  const db = new SchedulingFakeDb();
  for (const [c, name] of [[KIM, 'Kim'], [NOA, 'Kim'], [LEE, 'Lee']]) db.addUser({ id: c, name, role: 'coach' });
  db.addUser({ id: OWN, name: 'Own', role: 'owner' });
  const people: Record<string, { id: string; role: string; coach_id: string | null }> = {};
  const add = (who: string, coach: string | null) => {
    db.addUser({ id: who, name: 'Ana', role: 'student', coach_id: coach });
    people[who] = { id: who, role: 'student', coach_id: coach };
  };
  add(ANA, KIM); add(BEN, KIM); add(ZED, NOA); add(SOL, null); add(DEE, OWN);
  for (const c of [KIM, NOA, LEE]) people[c] = { id: c, role: 'coach', coach_id: null };
  people[OWN] = { id: OWN, role: 'owner', coach_id: null };
  for (const [c, k] of [[KIM, K], [NOA, N], [LEE, L], [OWN, O]] as const) {
    const t = { coach_id: c, name: 'Call', duration_minutes: 30 };
    db.addSessionType({ ...t, id: k.ask });
    db.addSessionType({ ...t, id: k.now, auto_approve: true });
    db.addSessionType({ ...t, id: k.hello, auto_approve: true, is_welcome: true });
    db.addSessionType({ ...t, id: k.old, archived_at: NOW });
  }
  for (const t of db.sessionTypes) t.created_at = new Date(Date.UTC(2026, 0, 1, 0, 0, Number(String(t.id).slice(-1))));
  for (let d = 0; d <= 6; d++) for (const c of [KIM, LEE]) db.addWindow(c, d, 540, 1020); // Noa has no hours
  const told: unknown[] = [];
  const emitter = new BookingEmitter(
    Object.assign(Object.create(NotificationsService.prototype) as NotificationsService, {
      createNotification: async (...a: unknown[]) => (told.push(['notice', ...a]), { id: 'n' }),
      sendPush: async (...a: unknown[]) => (told.push(['push', ...a]), QUEUED),
      getPreferences: async (user_id: string) => ({ user_id, booking_push: true, muted: false }),
    }),
    asPrisma(db),
  );
  const audit = Object.assign(Object.create(AuditService.prototype) as AuditService, {
    write: async (a: unknown) => void told.push(['audit', a]),
  });
  const svc = new SchedulingService(
    asPrisma(db),
    audit,
    new SchedulingProviderRegistry(new StubCalendarAdapter(), new GoogleCalendarAdapter(), new StubVideoAdapter(), new GoogleMeetAdapter(), new ZoomVideoAdapter()),
    emitter,
  );
  const mod = await Test.createTestingModule({
    controllers: [SchedulingController],
    providers: [{ provide: SchedulingService, useValue: svc }],
  })
    .overrideGuard(JwtAuthGuard)
    .useValue({
      canActivate: (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        req.user = { ...people[req.headers['x-who']], email: null };
        return true;
      },
    })
    .overrideGuard(ClientEntitlementGuard)
    .useValue({ canActivate: () => true })
    .compile();
  const app = mod.createNestApplication();
  app.useGlobalPipes(new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }));
  app.useGlobalFilters(new HttpExceptionFilter());
  app.useGlobalInterceptors(new CacheControlInterceptor());
  await app.listen(0);
  apps.push(app);
  const base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  const call = async (who: string, method: string, path: string, body?: unknown): Promise<Reply> => {
    const r = await fetch(`${base}/scheduling/${path}`, {
      method,
      headers: { 'x-who': who, 'content-type': 'application/json', connection: 'close' },
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await r.text();
    const headers = Object.fromEntries([...r.headers.entries()].filter(([h]) => h !== 'etag' && h !== 'date'));
    return { status: r.status, headers, text, body: text ? JSON.parse(text) : null };
  };
  const times = (who: string, coach: string, type?: string, from = at(13, '00:00'), to = at(14, '00:00')) =>
    call(who, 'GET', `coaches/${coach}/open-slots?from=${from}&to=${to}${type ? `&session_type_id=${type}` : ''}`);
  const ask = (who: string, coach: string, type: string | undefined, start: string, extra: object = {}, min = 30) =>
    call(who, 'POST', 'sessions', { coach_id: coach, session_type_id: type, title: 'Call', start_at: start, end_at: plus(start, min), ...extra });
  const move = (who: string, sid: string, start: string, min = 30) =>
    call(who, 'POST', `sessions/${sid}/reschedule`, { start_at: start, end_at: plus(start, min) });
  const seed = (sid: string, coach: string, client: string, status: string, start: string, type: string | null) =>
    db.addSession({
      id: sid, coach_id: coach, client_id: client, session_type_id: type, status, title: 'Call',
      start_at: new Date(start), end_at: new Date(plus(start, 30)),
      request_expires_at: status === 'requested' ? new Date(plus(NOW.toISOString(), 2880)) : null,
    });
  return { db, svc, told, people, add, call, times, ask, move, seed };
}
const apps: INestApplication[] = [];
/** Kim and Noa, Ana and Zed, and their kinds read the same afterwards. */
const same = (r: Reply) => ({
  ...r,
  body: undefined,
  text: r.text.replaceAll(NOA, KIM).replaceAll(ZED, ANA).replaceAll(id(20), id(10)).replace(/0000000020(\d)/g, '0000000010$1'),
});
const logs: string[] = [];

beforeAll(() => {
  jest.useFakeTimers({
    doNotFake: ['nextTick', 'setImmediate', 'clearImmediate', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'queueMicrotask', 'hrtime', 'performance'],
    now: NOW,
  });
  const keep = (...a: unknown[]) => void logs.push(JSON.stringify(a));
  Logger.overrideLogger({ log: keep, error: keep, warn: keep, debug: keep, verbose: keep, fatal: keep });
});
afterEach(async () => {
  while (apps.length) await apps.pop()?.close();
});
afterAll(() => jest.useRealTimers());

describe.each(WAYS)('%s', (_n, rows) => {
  it('d: byte by byte the answers of a client whose coach has no hours', async () => {
    const w = await world();
    w.db.blocks = [...rows];
    for (const [c, u, s] of [[KIM, ANA, 'k'], [NOA, ZED, 'n']]) {
      w.seed(`${s === 'k' ? id(901) : id(901).replace('0901', '0902')}`, c, u, 'scheduled', at(15, '10:00'), c === KIM ? K.ask : N.ask);
    }
    const sidA = id(901);
    const sidZ = id(902);
    const norm = (r: Reply) => JSON.stringify(same(r)).replaceAll(sidZ, sidA);
    const pairs: Array<[string, Promise<Reply>, Promise<Reply>]> = [
      ['times kind', w.times(ANA, KIM, K.now), w.times(ZED, NOA, N.now)],
      ['times no kind', w.times(ANA, KIM), w.times(ZED, NOA)],
      ['times 14 days', w.times(ANA, KIM, K.ask, at(6, '00:00'), at(20, '00:00')), w.times(ZED, NOA, N.ask, at(6, '00:00'), at(20, '00:00'))],
      ['times today', w.times(ANA, KIM, K.ask, at(5, '00:00'), at(6, '00:00')), w.times(ZED, NOA, N.ask, at(5, '00:00'), at(6, '00:00'))],
      ['times too long', w.times(ANA, KIM, K.ask, at(1, '00:00'), at(30, '00:00')), w.times(ZED, NOA, N.ask, at(1, '00:00'), at(30, '00:00'))],
      ['times old kind', w.times(ANA, KIM, K.old), w.times(ZED, NOA, N.old)],
      ['hours', w.call(ANA, 'GET', `coaches/${KIM}/availability`), w.call(ZED, 'GET', `coaches/${NOA}/availability`)],
      ['my coaches', w.call(ANA, 'GET', 'my-coaches'), w.call(ZED, 'GET', 'my-coaches')],
      ['kinds', w.call(ANA, 'GET', `coaches/${KIM}/session-types`), w.call(ZED, 'GET', `coaches/${NOA}/session-types`)],
      ...(['ask', 'now', 'hello'] as const).flatMap((k): Array<[string, Promise<Reply>, Promise<Reply>]> => [
        [`free ${k}`, w.ask(ANA, KIM, K[k], at(13, '10:00')), w.ask(ZED, NOA, N[k], at(13, '10:00'))],
        [`night ${k}`, w.ask(ANA, KIM, K[k], at(13, '03:00')), w.ask(ZED, NOA, N[k], at(13, '03:00'))],
      ]),
      ['no kind', w.ask(ANA, KIM, undefined, at(13, '10:00')), w.ask(ZED, NOA, undefined, at(13, '10:00'))],
      ['old kind', w.ask(ANA, KIM, K.old, at(13, '10:00')), w.ask(ZED, NOA, N.old, at(13, '10:00'))],
      ['wrong length', w.ask(ANA, KIM, K.now, at(13, '10:00'), {}, 45), w.ask(ZED, NOA, N.now, at(13, '10:00'), {}, 45)],
      ['past', w.ask(ANA, KIM, K.now, at(4, '10:00')), w.ask(ZED, NOA, N.now, at(4, '10:00'))],
      ['far', w.ask(ANA, KIM, K.now, at(300, '10:00')), w.ask(ZED, NOA, N.now, at(300, '10:00'))],
      ['a client id of its own', w.ask(ANA, KIM, K.now, at(13, '10:00'), { client_id: BEN }), w.ask(ZED, NOA, N.now, at(13, '10:00'), { client_id: BEN })],
      ['unknown offer', w.ask(ANA, KIM, K.now, at(13, '10:00'), { offer_message_id: id(77) }), w.ask(ZED, NOA, N.now, at(13, '10:00'), { offer_message_id: id(77) })],
      ['move', w.move(ANA, sidA, at(16, '10:00')), w.move(ZED, sidZ, at(16, '10:00'))],
      ['move past', w.move(ANA, sidA, at(4, '10:00')), w.move(ZED, sidZ, at(4, '10:00'))],
      ['move length', w.move(ANA, sidA, at(16, '10:00'), 60), w.move(ZED, sidZ, at(16, '10:00'), 60)],
    ];
    const off: string[] = [];
    for (const [name, a, z] of pairs) {
      const [x, y] = [await a, await z];
      if (norm(x) !== norm(y)) off.push(`${name}\n${norm(x)}\n${norm(y)}`);
    }
    expect(off).toEqual([]);
    expect(await w.ask(ANA, KIM, K.now, at(13, '10:00'))).toMatchObject({ status: 409, body: { code: 'SLOT_UNAVAILABLE', message: MSG } });
    expect(w.db.sessions).toHaveLength(2);
  });

  it('d: one answer, the same reads, no line, no notice, whatever stands in the calendar', async () => {
    const w = await world();
    await w.call(KIM, 'PATCH', 'coach/booking-options', { buffer_after_minutes: 15, daily_max_sessions: 2 });
    w.seed(id(903), KIM, BEN, 'scheduled', at(13, '10:00'), K.now);
    w.seed(id(904), KIM, BEN, 'requested', at(14, '10:00'), K.ask);
    w.seed(id(905), KIM, BEN, 'scheduled', at(14, '12:00'), K.now);
    w.db.addOverride({ coach_id: KIM, date: '2026-10-16', kind: 'block', start_minute: null, end_minute: null });
    w.db.blocks = [...rows];
    w.told.length = 0;
    logs.length = 0;
    const reads: string[] = [];
    for (const [m, d] of Object.entries(w.db)) {
      if (!d || typeof d !== 'object' || Array.isArray(d) || d instanceof Map) continue;
      for (const [f, fn] of Object.entries(d)) {
        if (typeof fn === 'function') Object.assign(d, { [f]: (...a: unknown[]) => (reads.push(`${m}.${f}`), (fn as (...x: unknown[]) => unknown)(...a)) });
      }
    }
    const seen = new Set<string>();
    for (const start of [at(13, '14:00'), at(13, '10:00'), at(13, '10:15'), at(13, '10:30'), at(14, '15:00'), at(14, '10:00'), at(16, '10:00'), at(13, '02:00')]) {
      reads.length = 0;
      const r = await w.ask(ANA, KIM, K.now, start);
      seen.add(`${r.status} ${r.text} ${JSON.stringify(r.headers)} ${reads.join(',')}`);
    }
    expect([...seen]).toHaveLength(1);
    expect(w.told).toEqual([]);
    expect(logs).toEqual([]);
    expect(w.db.sessions).toHaveLength(3);
  });

  it('b: every move of that client is refused and leaves the row; the coach moves', async () => {
    const w = await world();
    const all: Array<[string, string, string | null]> = [
      [id(910), 'scheduled', K.ask], [id(911), 'scheduled', K.now], [id(912), 'requested', K.ask],
      [id(913), 'scheduled', K.hello], [id(914), 'scheduled', null], [id(915), 'scheduled', K.old],
    ];
    all.forEach(([s, st, k], i) => w.seed(s, KIM, ANA, st, at(13 + i, '10:00'), k));
    w.db.blocks = [...rows];
    for (const [i, [s]] of all.entries()) {
      const before = structuredClone(w.db.sessions);
      for (const start of [at(21, '10:00'), at(13 + i, '10:15'), at(13 + i, '10:00'), at(21, '10:00')]) {
        expect(await w.move(ANA, s, start)).toMatchObject({ status: 409, body: { code: 'SLOT_UNAVAILABLE', message: MSG } });
      }
      expect(w.db.sessions).toEqual(before);
      expect((await w.move(KIM, s, at(13 + i, '12:00'))).status).toBe(200);
      expect(await w.move(ANA, s, at(13 + i, '13:00'))).toMatchObject({ status: 409, body: { code: 'SLOT_UNAVAILABLE' } });
      expect(w.db.sessions.find((x) => x.id === s)?.start_at).toEqual(new Date(at(13 + i, '12:00')));
    }
    // The same start with a new end: the kind has become longer since.
    const kind = w.db.sessionTypes.find((t) => t.id === K.now);
    if (kind) kind.duration_minutes = 60;
    expect(await w.move(ANA, id(911), at(14, '12:00'), 60)).toMatchObject({ status: 409, body: { code: 'SLOT_UNAVAILABLE', message: MSG } });
  });

  it('h: a cancel, a decline and a yes: the same answers, notices and audit rows as without a block', async () => {
    const run = async (blocked: boolean) => {
      const w = await world();
      const st = ['requested', 'scheduled', 'pending_provider'];
      st.forEach((s, i) => {
        w.seed(id(920 + i), KIM, ANA, s, at(13, `${10 + i}:00`), K.ask);
        w.seed(id(930 + i), KIM, ANA, s, at(14, `${10 + i}:00`), K.ask);
      });
      w.seed(id(940), KIM, ANA, 'requested', at(15, '10:00'), K.ask);
      w.seed(id(941), KIM, ANA, 'requested', at(15, '11:00'), K.ask);
      if (blocked) w.db.blocks = [...rows];
      const out: string[] = [];
      for (const i of [0, 1, 2]) {
        out.push((await w.call(ANA, 'POST', `sessions/${id(920 + i)}/cancel`, { reason: 'x' })).text);
        out.push((await w.call(KIM, 'POST', `sessions/${id(930 + i)}/cancel`, {})).text);
      }
      out.push((await w.call(KIM, 'POST', `sessions/${id(940)}/decline`, {})).text);
      out.push((await w.call(KIM, 'POST', `sessions/${id(941)}/approve`, {})).text);
      out.push((await w.call(ANA, 'GET', 'sessions')).text, (await w.call(KIM, 'GET', 'sessions')).text);
      return { out, told: w.told, states: w.db.sessions.map((s) => s.status) };
    };
    const strip = (v: unknown) => JSON.stringify(v).replace(/sess-[0-9a-f-]+/g, 'sess');
    const open = await run(false);
    expect(open.told.length).toBeGreaterThan(8);
    expect(open.states.slice(0, 6)).toEqual(Array(6).fill('canceled'));
    expect(strip(await run(true))).toBe(strip(open));
  });
});

describe('c and e: the others', () => {
  it('one client in a block, forty-four others, in mixed order, through a booking, a cancel and new hours', async () => {
    const w = await world();
    const others = Array.from({ length: 43 }, (_, i) => id(500 + i));
    others.forEach((o) => w.add(o, KIM));
    others.push(BEN);
    w.db.blocks = [row(KIM, ANA), row(ANA, KIM)];
    const round = async (want: number, type = K.now, from = at(13, '00:00'), to = at(14, '00:00')) => {
      const order = others.flatMap((o, i) => (i % 3 === 0 ? [ANA, o] : [o]));
      const got = await Promise.all(order.map(async (o) => [o, await w.times(o, KIM, type, from, to)] as const));
      for (const [o, r] of got) expect([o, r.body.slots.length]).toEqual([o, o === ANA ? 0 : want]);
    };
    await round(16);
    await round(16); // from the stored list
    expect((await w.times(ANA, KIM, K.now)).body.slots).toEqual([]);
    const { body } = await w.ask(BEN, KIM, K.now, at(13, '10:00'));
    expect((await w.times(ANA, KIM, K.now)).body.slots).toEqual([]);
    await round(15);
    await round(15, K.ask);
    await w.call(BEN, 'POST', `sessions/${body.id}/cancel`, {});
    await round(16);
    await w.call(KIM, 'POST', `coaches/${KIM}/availability`, { windows: [{ day_of_week: 2, start_minute: 540, end_minute: 600 }] });
    await round(2);
    await round(2, K.now, at(12, '00:00'), at(15, '00:00'));
    await round(0, K.now, at(5, '00:00'), at(6, '00:00'));
  });

  it('one direction taken back keeps it closed, both open it; other blocks and an old coach do nothing', async () => {
    const w = await world();
    w.db.blocks = [row(KIM, ANA), row(ANA, KIM)];
    expect((await w.times(ANA, KIM, K.now)).body.slots).toHaveLength(0);
    for (const left of [row(KIM, ANA), row(ANA, KIM)]) {
      w.db.blocks = [left];
      expect((await w.times(ANA, KIM, K.now)).body.slots).toHaveLength(0);
      expect((await w.ask(ANA, KIM, K.now, at(13, '10:00'))).status).toBe(409);
    }
    w.db.blocks = [row(ANA, BEN), row(BEN, ANA), row(KIM, BEN), row(LEE, ANA), row(ANA, NOA)];
    expect((await w.times(ANA, KIM, K.now)).body.slots).toHaveLength(16);
    expect((await w.ask(ANA, KIM, K.now, at(13, '10:00'))).status).toBe(201);
    // Ana moves to Lee; the block with Kim, the old coach, stays behind.
    w.db.blocks = [row(KIM, ANA)];
    w.people[ANA].coach_id = LEE;
    for (const u of w.db.users) if (u.id === ANA) u.coach_id = LEE;
    expect(await w.times(ANA, KIM, K.now)).toMatchObject({ status: 403 });
    expect(await w.ask(ANA, KIM, K.now, at(13, '11:00'))).toMatchObject({ status: 403 });
    expect((await w.times(ANA, LEE, L.now)).body.slots).toHaveLength(16);
    expect((await w.ask(ANA, LEE, L.now, at(13, '11:00'))).status).toBe(201);
  });

  it('g: the coach routes and other calendars read the same refusal with and without the block', async () => {
    const w = await world();
    const seat = { head_coach_id: KIM, sub_coach_id: LEE };
    w.db.subAssignments.push({ ...seat, client_id: ANA, unassigned_at: null, assigned_at: NOW });
    w.db.teamAssignments.push({ ...seat, id: 'seat', archived_at: null });
    w.seed(id(950), KIM, ANA, 'requested', at(15, '10:00'), K.ask);
    w.seed(id(951), LEE, ANA, 'scheduled', at(15, '10:00'), L.now);
    const week = `from=${at(12, '00:00')}&to=${at(19, '00:00')}`;
    const tries = (): Array<() => Promise<Reply>> => [
      () => w.call(ANA, 'GET', `coach/calendar?${week}`),
      () => w.call(ANA, 'GET', 'coach/booking-options'),
      () => w.call(ANA, 'GET', 'coach/availability-overrides'),
      () => w.call(ANA, 'POST', `coaches/${KIM}/availability`, { windows: [] }),
      () => w.call(ANA, 'POST', `sessions/${id(950)}/approve`, {}),
      () => w.call(ANA, 'POST', `sessions/${id(950)}/manual-video-link`, { video_url: 'https://meet.example.com/a' }),
      () => w.call(ANA, 'POST', `sessions/${id(950)}/complete`, {}),
      () => w.ask(ANA, NOA, N.now, at(13, '10:00')),
      () => w.ask(ANA, KIM, L.now, at(13, '10:00')),
      () => w.times(ANA, NOA, N.now),
      () => w.times(SOL, KIM, K.now),
      () => w.call(SOL, 'GET', `coaches/${KIM}/availability`),
      () => w.ask(SOL, KIM, K.now, at(13, '10:00')),
      () => w.times(DEE, OWN, O.now),
      () => w.ask(DEE, OWN, O.now, at(13, '10:00')),
    ];
    const read = async () => {
      const out: string[] = [];
      for (const t of tries()) {
        const r = await t();
        expect(r.status).toBeGreaterThanOrEqual(400);
        out.push(`${r.status} ${r.text}`);
      }
      return out;
    };
    const before = await read();
    w.db.blocks = [row(KIM, ANA), row(KIM, SOL), row(SOL, KIM), row(OWN, DEE), row(NOA, ANA)];
    expect(await read()).toEqual(before);
    // The second coach's calendar with a block of the head coach only: closed, also for a move there; a cancel works.
    expect((await w.times(ANA, LEE, L.now)).body.slots).toEqual([]);
    expect((await w.call(ANA, 'GET', `coaches/${LEE}/availability`)).body).toEqual([]);
    expect(await w.ask(ANA, LEE, L.now, at(13, '10:00'))).toMatchObject({ status: 409, body: { code: 'SLOT_UNAVAILABLE' } });
    expect(await w.move(ANA, id(951), at(16, '10:00'))).toMatchObject({ status: 409, body: { code: 'SLOT_UNAVAILABLE' } });
    expect((await w.call(ANA, 'POST', `sessions/${id(951)}/cancel`, {})).status).toBe(200);
  });

  it('a: a list from before, a lost answer, and sixteen taps at once', async () => {
    const w = await world();
    const list = (await w.times(ANA, KIM, K.now)).body.slots as Array<{ start_at: string }>;
    expect(list).toHaveLength(16);
    const first = await w.ask(ANA, KIM, K.now, list[0].start_at);
    expect(first.status).toBe(201); // its answer is lost
    w.db.blocks = [row(KIM, ANA)];
    const again = await Promise.all(list.map((s) => w.ask(ANA, KIM, K.now, s.start_at)));
    expect(new Set(again.map((r) => `${r.status} ${r.body.code} ${r.body.message}`))).toEqual(new Set([`409 SLOT_UNAVAILABLE ${MSG}`]));
    expect(w.db.sessions).toHaveLength(1);
    expect((await w.call(ANA, 'GET', 'sessions')).body).toHaveLength(1);
  });
});

describe('an offer and a block with one coach of a team (Team Mode, off in v1)', () => {
  it('an offer of the second coach: closed by a block with either coach; what the card says', async () => {
    const O2 = await import('./utils/time-offer-world');
    const w = O2.offerWorld();
    const m = await w.send([O2.THU_18Z], { session_type_id: O2.SECOND_KIND }, O2.SECOND);
    const cards: string[] = [];
    const seen = async () => {
      const r = JSON.stringify(await w.read(m));
      cards.push(/"state":"(\w+)"/.exec(r)?.[1] ?? 'no card');
    };
    await seen();
    for (const [a, b] of [[O2.HEAD, O2.ANA], [O2.ANA, O2.HEAD], [O2.SECOND, O2.ANA], [O2.ANA, O2.SECOND]]) {
      w.db.blocks = [row(a, b)];
      await expect(w.book(m, O2.THU_18Z)).rejects.toMatchObject({ response: { code: 'OFFER_UNAVAILABLE' } });
      await expect(w.book(m, O2.THU_18Z, { offer_message_id: undefined })).rejects.toMatchObject({
        response: { code: 'SLOT_UNAVAILABLE', message: MSG },
      });
      await seen();
    }
    process.stdout.write(`CARDS ${cards.join(' ')}\n`);
    w.db.blocks = [];
    await expect(w.book(m, O2.THU_18Z)).resolves.toMatchObject({ status: 'scheduled' });
  });
});
