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

(DB_URL ? describe : describe.skip)('LS #1376 second attacks (live Postgres)', () => {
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

  it('races: delete for everyone and the tap in the same moment', async () => {
    const out: Record<string, number> = {};
    for (let round = 0; round < 24; round++) {
      await prisma.coachingSession.deleteMany({ where: { coach_id: HEAD } });
      const t = day(6, (round % 8) * 60), offer = await send([t]);
      const thread = await messaging.resolveThreadForCoach(HEAD, ANA);
      const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
      const [tap, gone] = await Promise.all([
        wait(round % 3 === 0 ? 4 : 0).then(() => code(book(offer, t))),
        wait(round % 3 === 1 ? 12 : round % 3 === 2 ? 6 : 0).then(() => code(actions.delete(thread, offer.id))),
      ]);
      const live = (await sessions()).filter((s) => s.status === 'scheduled');
      const row = await prisma.coachMessage.findUniqueOrThrow({ where: { id: offer.id }, include: { card: true } });
      const key = `${tap}/${gone.slice(0, 20)}/sessions ${live.length}/card ${row.card ? 'stays' : 'gone'}`;
      out[key] = (out[key] ?? 0) + 1;
      expect(tap.startsWith('unexpected') || gone.startsWith('unexpected')).toBe(false);
      expect(['ok:scheduled', 'OFFER_UNAVAILABLE']).toContain(tap);
      expect(live).toHaveLength(tap === 'ok:scheduled' ? 1 : 0);
      expect(row.deleted_at).not.toBeNull();
      expect(row.card).toBeNull();
      if (!live.length) expect(await code(book(offer, t))).toBe('OFFER_UNAVAILABLE');
    }
    // eslint-disable-next-line no-console
    console.log('LS-C1', JSON.stringify(out));
  }, 120_000);

  for (const v2 of ['true', 'false']) {
    it(`reads of a page of 30, message actions ${v2}`, async () => {
      process.env.FEATURE_MESSAGING_CORE_V2 = v2;
      try {
        for (let i = 0; i < 30; i++) await coach.send(req(HEAD), ANA, { body: `Message ${i}` } as never);
        const page = async (closed: boolean) => {
          await new Promise((r) => setTimeout(r, 60));
          sql.length = 0;
          count = true;
          if (closed) await messaging.listThreadForClient(ANA, { limit: 30 } as never, () => undefined);
          else await messaging.listThreadForClient(ANA, { limit: 30 } as never);
          await new Promise((r) => setTimeout(r, 60));
          count = false;
          return sql.filter((q) => /^SELECT/i.test(q.trim()) && !/^SELECT 1$/i.test(q.trim())).length;
        };
        const got: Record<string, number[]> = { none: [await page(true), await page(false)] };
        const o: Row[] = [];
        for (let i = 0; i < 3; i++) o.push(await send([day(3 + i)]));
        got.three = [await page(true), await page(false)];
        for (let i = 0; i < 9; i++) await send([day(6 + i), day(20 + i)]);
        got.twelve = [await page(true), await page(false)];
        await book(o[1], day(4));
        got.booked = [await page(true), await page(false)];
        // eslint-disable-next-line no-console
        console.log(`LS-C2 v2=${v2} [with the closed header, without]`, JSON.stringify(got));
        expect(got.twelve).toEqual(got.three);
        expect([got.three[0] - got.none[0], got.booked[0] - got.none[0]]).toEqual([6, 7]);
      } finally {
        process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
      }
    }, 60_000);
  }
});
