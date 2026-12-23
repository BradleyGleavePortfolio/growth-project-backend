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

(DB_URL ? describe : describe.skip)('LS #1376 attacks (live Postgres)', () => {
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

  it('nothing but the offer itself gives the yes', async () => {
    const t = day(3), u = day(4), offer = await send([t, u]);
    const plain = (await coach.send(req(HEAD), ANA, { body: 'Hi' } as never)) as Row;
    const own = (await client.send(req(ANA), { body: 'Hi' } as never)) as Row;
    const forge = async (card_type: string, set: Row = {}, cardSet: Row = {}) =>
      prisma.coachMessage.create({
        data: {
          coach_id: HEAD, client_id: ANA, sender_id: HEAD, body: 'x', ...set,
          card: { create: { card_type, ref_id: ASK, snapshot: {
            coach_id: HEAD, session_type_id: ASK, title: 'x', duration_minutes: 30, coach_timezone: 'UTC', times: [t], booked: null, ...cardSet } } },
        } as never,
      });
    const booking = await forge('booking');
    const share = await forge('share', { sender_id: ANA });
    const byClient = await forge('time_offer', { sender_id: ANA });
    const noSender = await forge('time_offer', { sender_id: null });
    const noCoach = await forge('time_offer', { coach_id: null });
    const byOther = await forge('time_offer', { sender_id: OTHER, coach_id: OTHER }, { coach_id: OTHER, session_type_id: OTHERKIND });
    const bens = await send([t], {}, HEAD, BEN);
    const subs = await send([t], { session_type_id: SUBKIND }, SUB);
    const got: Row = {
      nobody: await code(book({ id: randomUUID() }, t)),
      plain: await code(book(plain, t)), own: await code(book(own, t)),
      booking: await code(book(booking, t)), share: await code(book(share, t)), byClient: await code(book(byClient, t)),
      noSender: await code(book(noSender, t)), noCoach: await code(book(noCoach, t)),
      byOtherHere: await code(book(byOther, t)), byOtherThere: await code(book(byOther, t, { coach_id: OTHER, session_type_id: OTHERKIND })),
      bens: await code(book(bens, t)), benTakesAnas: await code(book(offer, t, {}, BEN)),
      subInHead: await code(book(subs, t)), headInSub: await code(book(offer, t, { coach_id: SUB, session_type_id: SUBKIND })),
      subCardHeadKind: await code(book(subs, t, { coach_id: SUB })),
      start: await code(book(offer, day(5))), minute: await code(book(offer, plus(t, 1))), kind: await code(book(offer, t, { session_type_id: LONG, end_at: plus(t, 60) })),
      length: await code(book(offer, t, { end_at: plus(t, 60) })), coachRole: await code(book(offer, t, {}, HEAD)),
      upper: await code(book({ id: String(offer.id).toUpperCase() }, t)),
      notUuid: await code(book({ id: 'x' }, t)), card: await code(book(offer, day(5), { card: snap(offer) })),
      status: await code(book(offer, day(5), { status: 'scheduled' })), empty: await code(book({ id: '' }, t)),
    };
    // eslint-disable-next-line no-console
    console.log('LS-A1', JSON.stringify(got));
    expect(await sessions()).toEqual([]);
    const { byOtherThere, coachRole, notUuid, card, status, empty, headInSub, ...rest } = got;
    expect(new Set(Object.values(rest))).toEqual(new Set(['OFFER_UNAVAILABLE']));
    expect([byOtherThere, headInSub, coachRole]).toEqual(['COACH_NOT_BOOKABLE', 'OFFER_UNAVAILABLE', 'NOT_SESSION_PARTICIPANT']);
    expect([notUuid, card, status, empty]).toEqual(['Bad Request', 'Bad Request', 'Bad Request', 'Bad Request']);
    expect(await code(book(offer, u))).toBe('ok:scheduled');
    expect(await code(book(offer, t))).toBe('OFFER_UNAVAILABLE');
  });

  it('races: one time is booked once, one offer gives one session', async () => {
    const out: string[] = [];
    for (let round = 0; round < 8; round++) {
      await prisma.coachingSession.deleteMany({ where: { coach_id: HEAD } });
      const t = day(6, round * 60), people = [ANA, BEN, ...MORE];
      const offers = await Promise.all(people.map((p) => send([t], {}, HEAD, p)));
      const all = await Promise.all(offers.map((o, i) => code(book(o, t, {}, people[i]))));
      expect(all.filter((c) => c === 'ok:scheduled')).toHaveLength(1);
      expect(all.filter((c) => c === 'SLOT_TAKEN')).toHaveLength(5);
      expect(await sessions()).toHaveLength(1);
      // one client, three different times of one offer at once
      const three = [day(8, round * 60), day(9, round * 60), day(10, round * 60)];
      const one = await send(three);
      const tries = await Promise.all(three.map((s) => code(book(one, s))));
      expect(tries.sort()).toEqual(['OFFER_UNAVAILABLE', 'OFFER_UNAVAILABLE', 'ok:scheduled']);
      expect(await sessions()).toHaveLength(2);
      // the same time in two offers of one client, and a plain request of it, at once
      const s = day(12, round * 60), a = await send([s]), b = await send([s]);
      const mixed = await Promise.all([code(book(a, s)), code(book(b, s)), code(book(a, s, { offer_message_id: undefined }))]);
      out.push(mixed.join(' '));
      expect(mixed.filter((c) => c.startsWith('ok:'))).toHaveLength(1);
      expect(await sessions()).toHaveLength(3);
      const cards = await prisma.coachMessageCard.findMany({ where: { card_type: 'time_offer', message: { client_id: { in: people } } } });
      const live = new Set((await sessions()).map((x) => x.id));
      const marks = cards.flatMap((c) => ((c.snapshot as Row).booked ? [(c.snapshot as Row).booked.session_id] : []));
      expect(marks.every((m) => live.has(m)) || round > 0).toBe(true);
      expect(new Set(marks).size).toBe(marks.length);
    }
    // eslint-disable-next-line no-console
    console.log('LS-A2', JSON.stringify(out));
  }, 120_000);

  it('races: cancel, block and a change of coach in the same moment as the tap', async () => {
    const out: string[] = [];
    for (let round = 0; round < 10; round++) {
      await prisma.coachingSession.deleteMany({ where: { coach_id: HEAD } });
      const t = day(6, round * 60), offer = await send([t]);
      const first = await book(offer, t);
      const [again, gone] = await Promise.all([code(book(offer, t)), code(scheduling.cancelSession(await actor(HEAD), first.id, {}))]);
      expect(gone).toBe('ok:canceled');
      expect(['ok:scheduled', 'OFFER_UNAVAILABLE']).toContain(again);
      expect((await sessions()).filter((s) => s.status !== 'canceled')).toEqual([]);
      const v = day(7, round * 60), second = await send([v]);
      const [tap] = await Promise.all([code(book(second, v)), prisma.userBlock.create({ data: { blocker_id: HEAD, blocked_id: ANA } })]);
      const stand = (await sessions()).filter((s) => s.status === 'scheduled');
      expect(stand).toHaveLength(tap === 'ok:scheduled' ? 1 : 0);
      expect(['ok:scheduled', 'OFFER_UNAVAILABLE']).toContain(tap);
      await prisma.userBlock.deleteMany({});
      out.push(`${again} ${tap}`);
    }
    // eslint-disable-next-line no-console
    console.log('LS-A3', JSON.stringify(out));
  }, 120_000);

  it('one key five times in the same moment: one message, one card, one ping, one answer', async () => {
    for (let round = 0; round < 6; round++) {
      pings.length = 0;
      const t = day(6, round * 60), client_message_id = randomUUID();
      const all = await Promise.all(Array.from({ length: 5 }, () => send([t], { client_message_id })));
      expect(new Set(all.map((m) => m.id)).size).toBe(1);
      for (const m of all) expect(states(m)).toEqual(['open']);
      expect(await prisma.coachMessage.count({ where: { client_message_id } })).toBe(1);
      expect(await prisma.coachMessageCard.count({ where: { message_id: all[0].id } })).toBe(1);
      expect(pings).toHaveLength(1);
    }
  }, 60_000);

  it('the same key after the client booked, moved and canceled; a key of a deleted offer', async () => {
    const t = day(6), client_message_id = randomUUID(), offer = await send([t], { client_message_id });
    const s = await book(offer, t);
    expect(snap(await send([t], { client_message_id })).booked).toMatchObject({ session_id: s.id, status: 'scheduled' });
    await scheduling.rescheduleSession(await actor(ANA), s.id, { start_at: day(7), end_at: plus(day(7), 30) } as never);
    expect(snap(await asClient(offer.id)).booked).toMatchObject({ start_at: day(7), status: 'requested' });
    expect(await code(book(offer, t))).toBe('ok:requested');
    expect(await sessions()).toHaveLength(1);
    const k2 = randomUUID(), gone = await send([day(9)], { client_message_id: k2 });
    await actions.delete(await messaging.resolveThreadForCoach(HEAD, ANA), gone.id);
    const before = await prisma.coachMessage.count({});
    const again = await code(send([day(9)], { client_message_id: k2 }));
    // eslint-disable-next-line no-console
    console.log('LS-A4 key of a deleted offer:', again);
    expect(await prisma.coachMessage.count({})).toBe(before);
  });

  it('no call link and no name of another person before a booking; the view keeps the stored form in', async () => {
    const t = day(6), a = await send([t, day(7)]), b = await send([t], {}, HEAD, BEN);
    await book(b, t, {}, BEN);
    const seen = JSON.stringify([await client.listThread(req(ANA), {}), await client.listPins(req(ANA))]);
    expect(seen).not.toContain(LINK);
    expect(seen).not.toContain(BEN);
    expect(states(await asClient(a.id))).toEqual(['gone', 'open']);
    const thread = await messaging.resolveThreadForCoach(HEAD, ANA);
    for (const r of [await actions.pin(thread, a.id), await actions.unpin(thread, a.id), await actions.delete(thread, a.id)] as Row[]) {
      expect(r).not.toHaveProperty('card');
    }
    for (const role of ['anon', 'authenticated']) {
      const rows = await prisma.$transaction(async (tx) => {
        await tx.$executeRawUnsafe(`SET LOCAL ROLE ${role}`);
        return tx.$queryRawUnsafe('SELECT count(*)::int AS n FROM coach_message_cards');
      }).then((r) => JSON.stringify(r), (e) => (/denied/.test(String(e)) ? 'denied' : String(e)));
      expect(['denied', '[{"n":0}]']).toContain(rows);
    }
  });

  it('reads of a page of 30', async () => {
    for (let i = 0; i < 30; i++) await coach.send(req(HEAD), ANA, { body: `Message ${i}` } as never);
    const page = async () => {
      await new Promise((r) => setTimeout(r, 60));
      sql.length = 0;
      count = true;
      await client.listThread(req(ANA), { limit: 30 } as never);
      await new Promise((r) => setTimeout(r, 60));
      count = false;
      return sql.filter((q) => /^SELECT/i.test(q.trim()) && !/^SELECT 1$/i.test(q.trim())).length;
    };
    const none = await page();
    const o = [await send([day(3)]), await send([day(4)]), await send([day(5)])];
    const three = await page();
    await book(o[1], day(4));
    const booked = await page();
    // eslint-disable-next-line no-console
    console.log('LS-A5 selects', none, three, booked);
    expect([none, three, booked]).toEqual([7, 13, 14]);
  });

  it('a welcome call offered twice: booked once', async () => {
    const a = await send([day(3)], { session_type_id: WELCOME }), b = await send([day(4)], { session_type_id: WELCOME });
    const w = { session_type_id: WELCOME };
    const both = await Promise.all([code(book(a, day(3), w)), code(book(b, day(4), w))]);
    expect(both.sort()).toEqual(['WELCOME_ALREADY_BOOKED', 'ok:scheduled']);
  });

  it('a client who changed coach, and one who came back', async () => {
    const t = day(6), offer = await send([t]);
    await prisma.user.update({ where: { id: ANA }, data: { coach_id: OTHER } });
    expect(await code(book(offer, t))).toBe('COACH_NOT_BOOKABLE');
    expect(await code(send([t]))).toBe('Not Found');
    expect(await client.listThread(req(ANA), {})).toEqual([]);
    await prisma.user.update({ where: { id: ANA }, data: { coach_id: HEAD } });
    expect(states(await asClient(offer.id))).toEqual(['open']);
    expect(await code(book(offer, t))).toBe('ok:scheduled');
  });

  describe('what the view calls open a booking accepts, with blocks in a team', () => {
    it('HOLE-1: the client is in a block with the head coach, the second coach offers', async () => {
      const t = day(6);
      await prisma.userBlock.create({ data: { blocker_id: ANA, blocked_id: HEAD } });
      const k = { session_type_id: SUBKIND };
      const sent = await send([t], k, SUB).catch((e) => ({ refused: (e as HttpException).getStatus?.() }) as Row);
      const read = sent.id ? await asCoach(sent.id, SUB) : {};
      const tap = sent.id ? await code(book(sent, t, { coach_id: SUB, ...k })) : 'not sent';
      // eslint-disable-next-line no-console
      console.log('LS-B1', JSON.stringify({ sent: sent.id ? states(sent) : sent, read: states(read), clientSees: ((await client.listThread(req(ANA), {})) as Row[]).length, tap }));
      if (sent.id) expect([states(sent)[0] === 'open', tap]).toEqual([tap.startsWith('ok'), tap]);
    });
    it('HOLE-2: the client is in a block with the second coach since; the head coach reads the chat', async () => {
      const t = day(6), k = { session_type_id: SUBKIND }, sent = await send([t], k, SUB);
      await prisma.userBlock.create({ data: { blocker_id: ANA, blocked_id: SUB } });
      const read = await asCoach(sent.id, HEAD);
      const tap = await code(book(sent, t, { coach_id: SUB, ...k }));
      // eslint-disable-next-line no-console
      console.log('LS-B2', JSON.stringify({ head: states(read), client: ((await client.listThread(req(ANA), {})) as Row[]).length, tap }));
      expect([states(read)[0] === 'open', tap]).toEqual([tap.startsWith('ok'), tap]);
    });
  });
});
