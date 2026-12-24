// LO seat, #1384: Ana, Kim and Ben over HTTP on the replayed chain. The real routes, pipe, filter, services and rows.
import { randomUUID } from 'crypto';
import type { AddressInfo } from 'net';
import { CanActivate, ExecutionContext, INestApplication, ValidationPipe } from '@nestjs/common';
import { Test } from '@nestjs/testing';
import { AnalyticsService } from '../../src/analytics/analytics.service';
import { AuditService } from '../../src/audit/audit.service';
import { JwtAuthGuard } from '../../src/auth/auth.guard';
import { RolesGuard } from '../../src/auth/roles.guard';
import { ClientEntitlementGuard } from '../../src/common/guards/client-entitlement.guard';
import { HttpExceptionFilter } from '../../src/filters/http-exception.filter';
import { MessagesSafetyController } from '../../src/messages-safety/messages-safety.controller';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { GoogleCalendarAdapter } from '../../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling/providers/zoom-video.adapter';
import { SchedulingController } from '../../src/scheduling/scheduling.controller';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') throw new Error('lo-walk: no TEST_DATABASE_URL');

type Who = 'KIM' | 'ANA' | 'BEN' | 'OWNER' | 'LEE';
type Answer = { status: number; body: any };
const DAY = 86_400_000;

(DB_URL ? describe : describe.skip)('LO walk #1384', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=10') } },
  });
  let app: INestApplication;
  let base = '';
  let notices = 0;

  beforeAll(async () => {
    const auth: CanActivate = {
      canActivate: async (ctx: ExecutionContext) => {
        const req = ctx.switchToHttp().getRequest();
        req.user = await prisma.user.findUnique({ where: { id: req.headers['x-user'] } });
        return !!req.user;
      },
    };
    const open: CanActivate = { canActivate: () => true };
    const audit = new AuditService(prisma);
    const count = async () => {
      notices += 1;
      return { id: 'n' };
    };
    const emitter = new BookingEmitter(
      stub<NotificationsService>({
        createNotification: count,
        getPreferences: async (user_id: string) => ({ user_id, booking_push: true, muted: false }),
        sendPush: async () => {
          notices += 1;
          return { code: 'queued', notBefore: new Date(0) };
        },
      }),
      prisma,
    );
    const svc = new SchedulingService(
      prisma,
      audit,
      new SchedulingProviderRegistry(
        new StubCalendarAdapter(),
        new GoogleCalendarAdapter(),
        new StubVideoAdapter(),
        new GoogleMeetAdapter(),
        new ZoomVideoAdapter(),
      ),
      emitter,
    );
    const safety = new MessagesSafetyService(prisma, audit, new AnalyticsService());
    const mod = await Test.createTestingModule({
      controllers: [SchedulingController, MessagesSafetyController],
      providers: [
        { provide: SchedulingService, useValue: svc },
        { provide: MessagesSafetyService, useValue: safety },
      ],
    })
      .overrideGuard(JwtAuthGuard)
      .useValue(auth)
      .overrideGuard(RolesGuard)
      .useValue(open)
      .overrideGuard(ClientEntitlementGuard)
      .useValue(open)
      .compile();
    app = mod.createNestApplication();
    app.useGlobalPipes(
      new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true }),
    );
    app.useGlobalFilters(new HttpExceptionFilter());
    await app.listen(0, '127.0.0.1');
    base = `http://127.0.0.1:${(app.getHttpServer().address() as AddressInfo).port}`;
  }, 60_000);
  afterAll(async () => {
    await app?.close();
    await prisma.$disconnect();
  });

  async function world() {
    const id = Object.fromEntries(
      ['KIM', 'ANA', 'BEN', 'OWNER', 'LEE'].map((k) => [k, randomUUID()]),
    ) as Record<Who, string>;
    const role = { KIM: 'coach', LEE: 'coach', OWNER: 'owner', ANA: 'student', BEN: 'student' } as const;
    for (const k of ['KIM', 'LEE', 'OWNER', 'ANA', 'BEN'] as Who[]) {
      await prisma.user.create({
        data: {
          id: id[k],
          supabase_id: randomUUID(),
          email: `${id[k]}@example.test`,
          name: k,
          role: role[k],
          coach_id: k === 'ANA' || k === 'BEN' ? id.KIM : null,
        },
      });
    }
    await prisma.coachProfile.create({ data: { user_id: id.KIM, timezone: 'UTC', invite_code: randomUUID().slice(0, 8) } });
    const kind = { ask: randomUUID(), instant: randomUUID(), welcome: randomUUID(), gone: randomUUID() };
    for (const [name, kid] of Object.entries(kind)) {
      await prisma.sessionType.create({
        data: {
          id: kid,
          coach_id: id.KIM,
          name,
          duration_minutes: 30,
          auto_approve: name !== 'ask',
          is_welcome: name === 'welcome',
          archived_at: name === 'gone' ? new Date() : null,
        },
      });
    }
    await prisma.coachAvailability.createMany({
      data: [0, 1, 2, 3, 4, 5, 6].map((day_of_week) => ({
        coach_id: id.KIM,
        day_of_week,
        start_minute: 540,
        end_minute: 1020,
      })),
    });
    const call = async (who: Who, method: string, path: string, body?: unknown): Promise<Answer> => {
      const res = await fetch(base + path, {
        method,
        headers: { 'x-user': id[who], 'content-type': 'application/json' },
        body: body === undefined ? undefined : JSON.stringify(body),
      });
      const text = await res.text();
      const json = text ? JSON.parse(text) : null;
      if (json && !Array.isArray(json)) {
        for (const k of ['generated_at', 'timestamp', 'path', 'request_id']) delete json[k];
      }
      return { status: res.status, body: json };
    };
    const midnight = Math.floor(Date.now() / DAY) * DAY;
    const at = (day: number, hhmm: string) => {
      const [h, m] = hhmm.split(':').map(Number);
      return new Date(midnight + day * DAY + (h * 60 + m) * 60_000).toISOString();
    };
    const plus = (iso: string, m: number) => new Date(Date.parse(iso) + m * 60_000).toISOString();
    const ask = (who: Who, k: keyof typeof kind, start: string, minutes = 30) =>
      call(who, 'POST', '/scheduling/sessions', {
        coach_id: id.KIM,
        session_type_id: kind[k],
        title: 'Call',
        start_at: start,
        end_at: plus(start, minutes),
      });
    const act = (who: Who, sid: string, what: string, body: unknown = {}) =>
      call(who, 'POST', `/scheduling/sessions/${sid}/${what}`, body);
    const move = (who: Who, sid: string, start: string) =>
      act(who, sid, 'reschedule', { start_at: start, end_at: plus(start, 30) });
    const slotsPath = (from: string, to: string, more = '') =>
      `/scheduling/coaches/${id.KIM}/open-slots?from=${from}&to=${to}${more}`;
    const rows = () =>
      prisma.coachingSession.findMany({ where: { coach_id: id.KIM }, orderBy: { id: 'asc' } });
    const audits = () =>
      prisma.auditLog.count({ where: { actor_id: id.ANA, target_type: 'coaching_session' } });
    return { id, kind, call, at, plus, ask, act, move, slotsPath, rows, audits };
  }

  it.each([
    ['Kim blocks Ana', 'KIM', 'ANA'],
    ['Ana blocks Kim', 'ANA', 'KIM'],
  ] as Array<[string, Who, Who]>)('%s: the nine checks, every route, field by field', async (_n, a, b) => {
    const w = await world();
    const { id, kind, call, at, plus, ask, act, move, slotsPath, rows, audits } = w;
    const ok = async (p: Promise<Answer>, status = 201) => {
      const r = await p;
      if (r.status !== status) throw new Error(`${r.status} ${JSON.stringify(r.body)}`);
      return r.body;
    };
    // 1. No block: Ana books as today.
    const thu = (await ok(ask('ANA', 'instant', at(5, '10:00')))).id;
    const conf = (await ok(ask('ANA', 'ask', at(7, '10:00')))).id;
    await ok(act('KIM', conf, 'approve'), 200);
    const wait1 = (await ok(ask('ANA', 'ask', at(6, '10:00')))).id;
    const wait2 = (await ok(ask('ANA', 'ask', at(6, '11:00')))).id;
    const wait3 = (await ok(ask('ANA', 'ask', at(6, '12:00')))).id;
    const welcome = (await ok(ask('ANA', 'welcome', at(7, '14:00')))).id;
    const bens = (await ok(ask('BEN', 'instant', at(8, '10:00')))).id;
    const soonAt = new Date(Date.now() + 3 * 3_600_000).toISOString();
    const soonReqAt = plus(soonAt, 60);
    const row = (o: object) =>
      prisma.coachingSession.create({
        data: { coach_id: id.KIM, client_id: id.ANA, session_type_id: kind.ask, title: 'Call', ...o } as never,
      });
    const soon = (await row({ status: 'scheduled', start_at: new Date(soonAt), end_at: new Date(plus(soonAt, 30)) })).id;
    const soonReq = (await row({ status: 'requested', start_at: new Date(soonReqAt), end_at: new Date(plus(soonReqAt, 30)), request_expires_at: new Date(plus(soonReqAt, -30)) })).id;
    const past = (await row({ status: 'completed', start_at: new Date(at(-2, '10:00')), end_at: new Date(at(-2, '10:30')), client_recap_md: 'Good work' })).id;

    const sessions = { thu, conf, wait1, wait2, wait3, welcome, soon, soonReq, past, bens };
    const paths: Record<string, string> = {
      'my-coaches': '/scheduling/my-coaches',
      kinds: `/scheduling/coaches/${id.KIM}/session-types`,
      'kinds archived': `/scheduling/coaches/${id.KIM}/session-types?include_archived=true`,
      HOURS: `/scheduling/coaches/${id.KIM}/availability`,
      'SLOTS ask day': slotsPath(at(9, '00:00'), at(10, '00:00'), `&session_type_id=${kind.ask}`),
      'SLOTS instant 14': slotsPath(at(1, '00:00'), at(15, '00:00'), `&session_type_id=${kind.instant}`),
      'SLOTS welcome 14 later': slotsPath(at(15, '00:00'), at(29, '00:00'), `&session_type_id=${kind.welcome}`),
      'SLOTS today': slotsPath(new Date(Math.floor(Date.now() / 60_000) * 60_000).toISOString(), at(3, '00:00'), `&session_type_id=${kind.ask}`),
      'SLOTS no kind 45': slotsPath(at(9, '00:00'), at(10, '00:00'), '&duration_minutes=45'),
      'bad: reversed': slotsPath(at(10, '00:00'), at(9, '00:00')),
      'bad: 20 days': slotsPath(at(1, '00:00'), at(21, '00:00')),
      'bad: kind': slotsPath(at(9, '00:00'), at(10, '00:00'), '&session_type_id=x'),
      'bad: gone kind': slotsPath(at(9, '00:00'), at(10, '00:00'), `&session_type_id=${kind.gone}`),
      'bad: strange kind': slotsPath(at(9, '00:00'), at(10, '00:00'), `&session_type_id=${randomUUID()}`),
      'bad: length': slotsPath(at(9, '00:00'), at(10, '00:00'), '&duration_minutes=0'),
      'other coach slots': `/scheduling/coaches/${id.LEE}/open-slots?from=${at(9, '00:00')}&to=${at(10, '00:00')}`,
      'other coach hours': `/scheduling/coaches/${id.LEE}/availability`,
      upcoming: '/scheduling/sessions?limit=50',
      waiting: '/scheduling/sessions?status=requested',
      pastlist: '/scheduling/sessions?scope=past',
      calendar: `/scheduling/coach/calendar?from=${at(4, '00:00')}&to=${at(11, '00:00')}`,
      options: '/scheduling/coach/booking-options',
      overrides: '/scheduling/coach/availability-overrides',
      ...Object.fromEntries(Object.entries(sessions).map(([n, s]) => [`one ${n}`, `/scheduling/sessions/${s}`])),
    };
    const people: Who[] = ['ANA', 'BEN', 'KIM', 'OWNER'];
    const read = async (who: Who) => {
      const out: Record<string, Answer> = {};
      for (const [n, p] of Object.entries(paths)) out[n] = await call(who, 'GET', p);
      return out;
    };
    // Refusals of Ana that must be the same with and without a block.
    const soonest = new Date(Math.floor((Date.now() + 3 * 60_000) / 60_000) * 60_000).toISOString();
    const early = async () => ({
      near: await ask('ANA', 'instant', soonest),
      far: await ask('ANA', 'instant', at(200, '10:00')),
      gone: await ask('ANA', 'gone', at(9, '10:00')),
      long: await ask('ANA', 'instant', at(9, '10:00'), 45),
      limit: await ask('ANA', 'ask', at(9, '10:00')),
      welcome: await ask('ANA', 'welcome', at(9, '10:00')),
      past: await ask('ANA', 'instant', at(-1, '10:00')),
      other: await call('ANA', 'POST', '/scheduling/sessions', { coach_id: id.LEE, session_type_id: kind.ask, title: 'x', start_at: at(9, '10:00'), end_at: at(9, '10:30') }),
      moveSoon: await move('ANA', soon, at(9, '10:00')),
      moveSoonReq: await move('ANA', soonReq, at(9, '10:00')),
      cancelSoon: await act('ANA', soon, 'cancel'),
      cancelSoonReq: await act('ANA', soonReq, 'cancel'),
      movePast: await move('ANA', past, at(9, '10:00')),
      approve: await act('ANA', wait1, 'approve'),
      foreign: await act('ANA', bens, 'cancel'),
    });
    const before = { read: {} as Record<string, Record<string, Answer>>, early: await early() };
    for (const p of people) before.read[p] = await read(p);
    expect(Object.fromEntries(Object.entries(before.early).map(([k, v]) => [k, v.body.code ?? v.status]))).toEqual({
      near: 'SESSION_IN_PAST', far: 'BEYOND_BOOKING_HORIZON', gone: 'SESSION_TYPE_UNAVAILABLE', long: 'DURATION_MISMATCH',
      limit: 'PENDING_REQUEST_LIMIT', welcome: 'WELCOME_ALREADY_BOOKED', past: 'SESSION_IN_PAST', other: 'COACH_NOT_BOOKABLE',
      moveSoon: 'CHANGES_LOCKED', moveSoonReq: 'CHANGES_LOCKED', cancelSoon: 'CHANGES_LOCKED', cancelSoonReq: 'CHANGES_LOCKED',
      movePast: 'SESSION_NOT_ACTIVE', approve: 'NOT_SESSION_PARTICIPANT', foreign: 'SESSION_NOT_FOUND',
    });
    expect(before.read.ANA['SLOTS instant 14'].body.slots.length).toBeGreaterThan(100);
    expect(before.read.ANA.HOURS.body).toHaveLength(7);
    // The words of a time outside the hours, read by Ben, who is in no block.
    const outside = await ask('BEN', 'instant', at(9, '03:00'));
    expect(outside).toMatchObject({ status: 409, body: { code: 'SLOT_UNAVAILABLE' } });

    // The block, over the real route.
    await ok(call(a, 'POST', `/users/${id[b]}/block`));
    const quiet = { rows: await rows(), notices };
    const anasAudit = await audits();

    // 2, 3, 8: every read of everyone, field by field.
    const changed: string[] = [];
    for (const p of people) {
      const after = await read(p);
      for (const n of Object.keys(paths)) {
        const was = before.read[p][n];
        if (p === 'ANA' && n === 'HOURS') expect(after[n]).toEqual({ status: 200, body: [] });
        else if (p === 'ANA' && n.startsWith('SLOTS')) expect(after[n]).toEqual({ status: 200, body: { ...was.body, slots: [] } });
        else expect([p, n, after[n]]).toEqual([p, n, was]);
        if (JSON.stringify(after[n]) !== JSON.stringify(was)) changed.push(`${p} ${n}`);
      }
    }
    expect(changed.sort()).toEqual(['ANA HOURS', 'ANA SLOTS ask day', 'ANA SLOTS instant 14', 'ANA SLOTS no kind 45', 'ANA SLOTS today', 'ANA SLOTS welcome 14 later'].sort());

    // Every earlier refusal the same.
    expect(await early()).toEqual(before.early);

    // 4: the tap from an older page, one answer whatever the calendar holds.
    const taps: Record<string, Answer> = {};
    taps.free = await ask('ANA', 'instant', at(9, '10:00'));
    taps.held = await ask('ANA', 'instant', at(8, '10:00'));
    taps.half = await ask('ANA', 'instant', at(8, '10:15'));
    taps.ownHeld = await ask('ANA', 'instant', at(5, '10:00'));
    taps.outside = await ask('ANA', 'instant', at(9, '03:00'));
    await ok(call('KIM', 'PATCH', '/scheduling/coach/booking-options', { buffer_after_minutes: 15, daily_max_sessions: 1 }), 200);
    taps.close = await ask('ANA', 'instant', at(8, '10:30'));
    taps.fullDay = await ask('ANA', 'instant', at(8, '15:00'));
    await ok(call('KIM', 'PATCH', '/scheduling/coach/booking-options', { buffer_after_minutes: 0, daily_max_sessions: null }), 200);
    // 6: Ana's moves.
    taps.moveThu = await move('ANA', thu, at(9, '11:00'));
    taps.moveConf = await move('ANA', conf, at(9, '11:00'));
    taps.moveWait = await move('ANA', wait1, at(9, '11:00'));
    taps.moveOntoBen = await move('ANA', thu, at(8, '10:00'));
    for (const [n, t] of Object.entries(taps)) expect([n, t]).toEqual([n, outside]);
    expect(await rows()).toEqual(quiet.rows);
    expect(notices).toBe(quiet.notices);
    expect(await audits()).toBe(anasAudit);

    // Ben, in the same minute.
    const benDay = await ok(call('BEN', 'GET', paths['SLOTS ask day']), 200);
    expect(benDay.slots).toEqual(before.read.BEN['SLOTS ask day'].body.slots);
    await ok(ask('BEN', 'instant', at(9, '10:00')));

    // 5, 6, 7: what stays can be used.
    const status = async (who: Who, s: string) => (await call(who, 'GET', `/scheduling/sessions/${s}`)).body;
    expect((await status('ANA', thu)).start_at).toBe(at(5, '10:00'));
    await ok(move('KIM', thu, at(5, '15:00')), 200);
    expect(await status('ANA', thu)).toMatchObject({ status: 'scheduled', start_at: at(5, '15:00'), moved_by_role: 'coach' });
    await ok(act('KIM', wait1, 'approve'), 200);
    await ok(act('KIM', wait2, 'decline'), 200);
    await ok(act('ANA', wait3, 'cancel'), 200);
    await ok(act('ANA', conf, 'cancel'), 200);
    await ok(act('KIM', welcome, 'cancel'), 200);
    await ok(act('KIM', soon, 'cancel'), 200);
    await ok(act('KIM', soonReq, 'decline'), 200);
    await ok(act('KIM', thu, 'manual-video-link', { video_url: 'https://meet.example.com/a' }), 200);
    expect(await status('ANA', thu)).toMatchObject({ video_url: 'https://meet.example.com/a', cancellable: true });
    expect(await Promise.all([wait1, wait2, wait3, conf, welcome, soon, soonReq].map(async (s) => (await status('ANA', s)).status)))
      .toEqual(['scheduled', 'declined', 'canceled', 'canceled', 'canceled', 'canceled', 'declined']);
    expect(await audits()).toBe(anasAudit + 2);
    // The welcome call and the waiting kind, both free again for a new one: still closed.
    expect(await ask('ANA', 'welcome', at(10, '10:00'))).toEqual(outside);
    expect(await ask('ANA', 'ask', at(10, '10:00'))).toEqual(outside);
    // The other person cannot take the block back.
    await ok(call(b, 'DELETE', `/users/${id[a]}/block`), 200);
    expect((await call('ANA', 'GET', paths['SLOTS ask day'])).body.slots).toEqual([]);

    // 9: taken back.
    await ok(call(a, 'DELETE', `/users/${id[b]}/block`), 200);
    const again = await ok(call('ANA', 'GET', paths['SLOTS ask day']), 200);
    expect(again).toEqual((await call('BEN', 'GET', paths['SLOTS ask day'])).body);
    expect(again.slots.length).toBeGreaterThan(10);
    expect((await call('ANA', 'GET', paths.HOURS)).body).toEqual(before.read.ANA.HOURS.body);
    for (const k of ['ask', 'instant', 'welcome'] as const) {
      await ok(ask('ANA', k, at(10, { ask: '10:00', instant: '11:00', welcome: '12:00' }[k])));
    }
    await ok(move('ANA', thu, at(10, '15:00')), 200);
  }, 120_000);
});
