/** Review of #1376: attacks on the yes without a second yes, on real Postgres with the real services. */
import 'reflect-metadata';
import { randomUUID } from 'crypto';
import { HttpException, ValidationPipe } from '@nestjs/common';
import type { CoachingSession } from '@prisma/client';
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { AnalyticsService } from '../../src/analytics/analytics.service';
import { AuditService } from '../../src/audit/audit.service';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { ClientMessagingController } from '../../src/messaging/client-messaging.controller';
import { CoachMessagingController } from '../../src/messaging/coach-messaging.controller';
import { MessageActionsService } from '../../src/messaging/message-actions.service';
import { MessagingInboxService } from '../../src/messaging/messaging-inbox.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { RequestSessionDto } from '../../src/scheduling/dto/scheduling.dto';
import { GoogleCalendarAdapter } from '../../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling/providers/zoom-video.adapter';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import type { ActorContext } from '../../src/scheduling/scheduling.types';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

type Row = Record<string, any>;
const DB_URL = liveTestDatabaseUrl();
const dep = <T extends object>(cls: { prototype: T }, impl: object): T =>
  Object.assign(Object.create(cls.prototype) as T, impl);
const LINK = 'https://meet.example.com/private-room';

(DB_URL ? describe : describe.skip)('LS #1376 forced orders (live Postgres)', () => {
  const prisma = new PrismaService({
    datasources: { db: { url: `${DB_URL}${DB_URL.includes('?') ? '&' : '?'}connection_limit=14` } },
    log: [{ emit: 'event', level: 'query' }],
  } as never);
  const sql: string[] = [];
  let count = false;
  (prisma as any).$on('query', (e: { query: string }) => {
    if (count) sql.push(e.query);
  });
  const HEAD = randomUUID(), SUB = randomUUID(), OTHER = randomUUID();
  const ANA = randomUUID(), BEN = randomUUID();
  const MORE = Array.from({ length: 4 }, () => randomUUID());
  const ASK = randomUUID(), LONG = randomUUID(), SUBKIND = randomUUID(), OTHERKIND = randomUUID(), WELCOME = randomUUID();
  const notices: Row[] = [];
  const audits: Row[] = [];
  const pings: string[] = [];
  const audit = dep(AuditService, { write: async (r: Row) => void audits.push(r) });
  const analytics = dep(AnalyticsService, { capture: () => undefined });
  const supabase = dep(SupabaseService, {
    pingChat: async (c: Row, e: string) => void pings.push(`${e} ${c.coachId} ${c.clientId}`),
  });
  const notifications = dep(NotificationsService, {
    createNotification: async (r: Row) => ({ id: `n-${notices.push(r)}` }),
    getPreferences: async (user_id: string) => ({ user_id, booking_inapp: true, muted: false }),
    sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }),
  });
  const registry = new SchedulingProviderRegistry(
    new StubCalendarAdapter(), new GoogleCalendarAdapter(), new StubVideoAdapter(), new GoogleMeetAdapter(), new ZoomVideoAdapter(),
  );
  const scheduling = new SchedulingService(prisma, audit, registry, new BookingEmitter(notifications, prisma));
  const messaging = new MessagingService(
    prisma, supabase, analytics, dep(PtmService, { emit: () => undefined }),
    dep(MessageReceivedEmitter, { emit: async () => undefined }), audit,
    dep(ClientAIContextService, { invalidateForUser: () => undefined }),
    new MessagesSafetyService(prisma, audit, analytics), new SubCoachScopeService(prisma),
  );
  const actions = new MessageActionsService(prisma, messaging, audit);
  const inbox = new MessagingInboxService(prisma, messaging, new SubCoachScopeService(prisma));
  const coach = new CoachMessagingController(messaging, actions, inbox);
  const client = new ClientMessagingController(messaging, actions, inbox);
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const roleOf: Record<string, string> = { [HEAD]: 'coach', [SUB]: 'coach', [OTHER]: 'coach' };
  const req = (who: string) => ({ user: { id: who, role: roleOf[who] ?? 'student' } }) as AuthedRequest;
  const actor = async (who: string): Promise<ActorContext> => {
    const u = await prisma.user.findUniqueOrThrow({ where: { id: who } });
    return { id: who, role: u.role as ActorContext['role'], email: null, coach_id: u.coach_id };
  };
  const day = (n: number, minutes = 0) => {
    const d = new Date();
    d.setUTCDate(d.getUTCDate() + n);
    d.setUTCHours(18, 0, 0, 0);
    return new Date(d.getTime() + minutes * 60_000).toISOString();
  };
  const plus = (iso: string, m: number) => new Date(Date.parse(iso) + m * 60_000).toISOString();
  const send = async (starts: string[], more: Row = {}, who = HEAD, to = ANA): Promise<Row> => {
    const types = Reflect.getMetadata('design:paramtypes', coach, 'sendTimeOffer');
    const body = { session_type_id: ASK, starts, client_message_id: randomUUID(), ...more };
    const dto = await pipe.transform(body, { type: 'body', metatype: types[2] });
    return coach.sendTimeOffer(req(who), to, dto, undefined) as Promise<Row>;
  };
  const book = async (offer: Row, start: string, more: Row = {}, who = ANA) => {
    const body = {
      coach_id: HEAD, session_type_id: ASK, title: 'x', start_at: start, end_at: plus(start, 30), offer_message_id: offer.id, ...more,
    };
    const dto = await pipe.transform(body, { type: 'body', metatype: RequestSessionDto });
    return scheduling.requestSession(await actor(who), dto);
  };
  const code = async (p: Promise<unknown>): Promise<string> => {
    try {
      const v = (await p) as Row;
      return `ok:${v?.status ?? ''}`;
    } catch (err) {
      if (!(err instanceof HttpException)) return `unexpected:${String(err).slice(0, 300)}`;
      const b = err.getResponse() as Row;
      return String(b.code ?? b.error ?? err.getStatus());
    }
  };
  const sessions = (): Promise<CoachingSession[]> => prisma.coachingSession.findMany({ where: { coach_id: { in: [HEAD, SUB, OTHER] } } });
  const snap = (m: Row): Row => m.card?.snapshot ?? {};
  const states = (m: Row) => (snap(m).times ?? []).map((t: Row) => t.state);
  const asClient = async (id: string, who = ANA): Promise<Row> =>
    ((await client.listThread(req(who), {})) as Row[]).find((r) => r.id === id) ?? {};
  const asCoach = async (id: string, who = HEAD, to = ANA): Promise<Row> =>
    ((await coach.listThread(req(who), to, {})) as Row[]).find((r) => r.id === id) ?? {};

  beforeAll(async () => {
    process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
    const user = (id: string, name: string, role: string, coach_id: string | null) => prisma.$executeRaw`
      INSERT INTO "User" ("id", "supabase_id", "email", "name", "role", "coach_id")
      VALUES (${id}, ${randomUUID()}, ${`ls-${id}@example.test`}, ${name}, ${role}::"Role", ${coach_id})`;
    await user(HEAD, 'Coach Kim', 'coach', null);
    await user(OTHER, 'Coach Uma', 'coach', null);
    await user(SUB, 'Coach Lee', 'coach', HEAD);
    await user(ANA, 'Ana', 'student', HEAD);
    await user(BEN, 'Ben', 'student', HEAD);
    for (const m of MORE) await user(m, 'Member', 'student', HEAD);
    await prisma.teamSubCoachAssignment.create({ data: { head_coach_id: HEAD, sub_coach_id: SUB } });
    for (const c of [ANA, BEN]) await prisma.subCoachAssignment.create({ data: { head_coach_id: HEAD, sub_coach_id: SUB, client_id: c } });
    const kind = (id: string, coach_id: string, name: string, more: Row = {}) =>
      prisma.sessionType.create({ data: { id, coach_id, name, duration_minutes: 30, auto_approve: false, ...more } });
    await kind(ASK, HEAD, 'Video check-in', { default_meeting_url: LINK });
    await kind(LONG, HEAD, 'Long call', { duration_minutes: 60 });
    await kind(WELCOME, HEAD, 'Welcome call', { is_welcome: true });
    await kind(SUBKIND, SUB, 'Form check');
    await kind(OTHERKIND, OTHER, 'Form check');
    for (const c of [HEAD, SUB, OTHER]) {
      await prisma.coachAvailability.createMany({
        data: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ coach_id: c, day_of_week: d, start_minute: 0, end_minute: 1440 })),
      });
    }
  }, 60_000);
  afterAll(() => prisma.$disconnect());
  beforeEach(async () => {
    await prisma.coachingSession.deleteMany({ where: { coach_id: { in: [HEAD, SUB, OTHER] } } });
    await prisma.coachMessage.deleteMany({ where: { client_id: { in: [ANA, BEN, ...MORE] } } });
    await prisma.userBlock.deleteMany({});
    await prisma.user.updateMany({ where: { id: { in: [ANA, BEN] } }, data: { coach_id: HEAD } });
    notices.length = audits.length = pings.length = 0;
  });

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  /** Sessions of Postgres that wait for a lock now: proof that the two calls really stand in line. */
  const waiting = async () =>
    Number((await prisma.$queryRawUnsafe<Row[]>(
      `SELECT count(*)::int AS n FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`,
    ))[0].n);
  const until = async (n: number) => {
    for (let i = 0; i < 200; i++) {
      if ((await waiting()) >= n) return;
      await sleep(10);
    }
    throw new Error(`never saw ${n} waiting`);
  };
  /** Holds the card row while the two calls line up behind it in the order given. */
  const inLine = async (cardOf: string, first: () => Promise<string>, second: () => Promise<string>) => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((r) => (release = r));
    let taken: () => void = () => undefined;
    const has = new Promise<void>((r) => (taken = r));
    const holder = prisma.$transaction(async (tx) => {
      await tx.$executeRawUnsafe('SELECT 1 FROM coach_message_cards WHERE message_id = $1 FOR UPDATE', cardOf);
      taken();
      await held;
    }, { timeout: 20_000 });
    await has;
    const a = first();
    await until(1);
    const b = second();
    await until(2);
    release();
    await holder;
    return Promise.all([a, b]);
  };

  it('forced: the booking stands at the mark, the delete comes behind it', async () => {
    const t = day(6), offer = await send([t]), thread = await messaging.resolveThreadForCoach(HEAD, ANA);
    const [tap, gone] = await inLine(offer.id, () => code(book(offer, t)), () => code(actions.delete(thread, offer.id)));
    const live = (await sessions()).filter((s) => s.status === 'scheduled');
    const row = await prisma.coachMessage.findUniqueOrThrow({ where: { id: offer.id }, include: { card: true } });
    // eslint-disable-next-line no-console
    console.log('LS-D1', JSON.stringify({ tap, gone, live: live.length, deleted: !!row.deleted_at, card: !!row.card }));
    expect([tap, live.length, !!row.deleted_at, row.card]).toEqual(['ok:scheduled', 1, true, null]);
    expect(await code(book(offer, t))).toBe('OFFER_UNAVAILABLE');
    expect(await sessions()).toHaveLength(1);
  }, 60_000);

  it('forced: the delete stands at the card, the booking comes behind it with the offer already read', async () => {
    const t = day(6), offer = await send([t]), thread = await messaging.resolveThreadForCoach(HEAD, ANA);
    const [gone, tap] = await inLine(offer.id, () => code(actions.delete(thread, offer.id)), () => code(book(offer, t)));
    const row = await prisma.coachMessage.findUniqueOrThrow({ where: { id: offer.id }, include: { card: true } });
    // eslint-disable-next-line no-console
    console.log('LS-D2', JSON.stringify({ tap, gone, live: (await sessions()).length, notices: notices.length, deleted: !!row.deleted_at, card: !!row.card }));
    expect([tap, (await sessions()).length, !!row.deleted_at, row.card]).toEqual(['OFFER_UNAVAILABLE', 0, true, null]);
    expect(notices.filter((n) => /session|booking/i.test(JSON.stringify(n)))).toEqual([]);
  }, 60_000);

  it('a sweep: the delete, the block and the cancel start 0 to 60 ms after the tap; both orders are seen', async () => {
    const seen: Record<string, Record<string, number>> = { delete: {}, block: {}, cancel: {} };
    const add = (k: string, v: string) => (seen[k][v] = (seen[k][v] ?? 0) + 1);
    for (let i = 0; i < 31; i++) {
      const ms = i * 2;
      await prisma.coachingSession.deleteMany({ where: { coach_id: HEAD } });
      const t = day(6, (i % 8) * 60), offer = await send([t]), thread = await messaging.resolveThreadForCoach(HEAD, ANA);
      const [tap, gone] = await Promise.all([code(book(offer, t)), sleep(ms).then(() => code(actions.delete(thread, offer.id)))]);
      const live = (await sessions()).filter((s) => s.status === 'scheduled').length;
      expect(gone.startsWith('ok')).toBe(true);
      expect(live).toBe(tap === 'ok:scheduled' ? 1 : 0);
      add('delete', tap);

      const v = day(8, (i % 8) * 60), b = await send([v]), before = (await sessions()).length;
      const [tapB] = await Promise.all([
        code(book(b, v)),
        sleep(ms).then(() => prisma.userBlock.create({ data: { blocker_id: HEAD, blocked_id: ANA } })),
      ]);
      expect((await sessions()).length - before).toBe(tapB === 'ok:scheduled' ? 1 : 0);
      add('block', tapB);
      await prisma.userBlock.deleteMany({});

      const c = day(10, (i % 8) * 60), o = await send([c]), first = await book(o, c), who = await actor(HEAD);
      const [again, off] = await Promise.all([
        sleep(i % 2 ? ms : 0).then(() => code(book(o, c))),
        sleep(i % 2 ? 0 : ms).then(() => code(scheduling.cancelSession(who, first.id, {}))),
      ]);
      expect(off).toBe('ok:canceled');
      expect((await sessions()).filter((s) => s.start_at.toISOString() === c && s.status !== 'canceled')).toEqual([]);
      add('cancel', again);
    }
    // eslint-disable-next-line no-console
    console.log('LS-D3', JSON.stringify(seen));
    for (const k of ['delete', 'block', 'cancel']) expect(Object.keys(seen[k]).sort()).toEqual(['OFFER_UNAVAILABLE', 'ok:scheduled']);
  }, 120_000);
});
