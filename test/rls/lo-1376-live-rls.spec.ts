// @ts-nocheck
/* LO lens live probe for growth-project-backend#1376: real services, the whole migration chain. Throwaway: never merged. */
import { randomUUID } from 'crypto';
import { AuditService } from '../../src/audit/audit.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PrismaService } from '../../src/prisma.service';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { MessageActionsService } from '../../src/messaging/message-actions.service';
import { MessagingInboxService } from '../../src/messaging/messaging-inbox.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling/providers/stub-video.adapter';
import { GoogleCalendarAdapter } from '../../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling/providers/google-meet.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling/providers/zoom-video.adapter';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
const url = DB_URL.replace(/connection_limit=\d+/, 'connection_limit=12');
process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
const out = [];
const code = (r) => (r.status === 'rejected' ? r.reason?.response?.code ?? r.reason?.response?.error ?? String(r.reason).slice(0, 200) : null);

describe('LO-1376 live', () => {
  const prisma = new PrismaService({ datasources: { db: { url } }, log: [{ emit: 'event', level: 'query' }] });
  const sql = [];
  prisma.$on('query', (e) => sql.push(e.query));
  const [C, A, B, T, W] = Array.from({ length: 5 }, () => randomUUID());
  const notes = [];
  const pings = [];
  let svc, chat, actions, inbox;
  const actor = (who) => ({ id: who, role: who === C ? 'coach' : 'student', email: null, coach_id: who === C ? null : C });
  const day = (d, h = 17, m = 0) => { const x = new Date(); x.setUTCDate(x.getUTCDate() + d); x.setUTCHours(h, m, 0, 0); return x.toISOString(); };
  const offer = (to, starts, key = randomUUID(), kind = T) => chat.sendTimeOffer({ id: C, role: 'coach' }, to, { session_type_id: kind, starts, client_message_id: key });
  const tap = (who, msg, start, kind = T) => svc.requestSession(actor(who), { coach_id: C, session_type_id: kind, title: 'x', start_at: start, end_at: new Date(Date.parse(start) + 1_800_000).toISOString(), offer_message_id: msg.id });
  const page = async () => { await new Promise((r) => setTimeout(r, 1500)); sql.length = 0; const rows = await chat.listThreadForClient(A, { limit: 30 }); await new Promise((r) => setTimeout(r, 50)); return { rows, selects: sql.filter((q) => /^SELECT/.test(q) && !/^SELECT 1$/.test(q)).length }; };

  beforeAll(async () => {
    for (const [id, role, coach] of [[C, 'coach', null], [A, 'student', C], [B, 'student', C]]) {
      await prisma.$executeRaw`INSERT INTO "User" ("id","supabase_id","email","name","role","coach_id") VALUES (${id}, ${randomUUID()}, ${`lo-${id}@example.test`}, ${`Person ${role}`}, ${role}::"Role", ${coach})`;
    }
    await prisma.coachProfile.create({ data: { user_id: C, timezone: 'America/Los_Angeles' } }).catch(async () => prisma.coachProfile.updateMany({ where: { user_id: C }, data: { timezone: 'America/Los_Angeles' } }));
    await prisma.notificationPreferences.create({ data: { user_id: A, timezone: 'America/New_York', timezone_updated_at: new Date() } });
    await prisma.sessionType.create({ data: { id: T, coach_id: C, name: 'Video check-in', duration_minutes: 30, auto_approve: false } });
    await prisma.sessionType.create({ data: { id: W, coach_id: C, name: 'Welcome call', duration_minutes: 30, auto_approve: false, is_welcome: true } });
    await prisma.coachAvailability.createMany({ data: [0, 1, 2, 3, 4, 5, 6].map((d) => ({ coach_id: C, day_of_week: d, start_minute: 0, end_minute: 1440 })) });
    const dep = (cls, impl) => Object.assign(Object.create(cls.prototype), impl);
    const audit = dep(AuditService, { write: async () => undefined });
    const notif = dep(NotificationsService, { createNotification: async (n) => { notes.push(n); return { id: `n${notes.length}` }; }, getPreferences: async (user_id) => ({ user_id, booking_inapp: true, booking_push: true, muted: false }), sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }) });
    svc = new SchedulingService(prisma, audit, new SchedulingProviderRegistry(new StubCalendarAdapter(), new GoogleCalendarAdapter(), new StubVideoAdapter(), new GoogleMeetAdapter(), new ZoomVideoAdapter()), new BookingEmitter(notif, prisma));
    const scope = new SubCoachScopeService(prisma);
    chat = new MessagingService(prisma, { pingChat: async (c, e) => pings.push(e) }, { capture: () => undefined }, { emit: () => undefined }, { emit: async () => undefined }, audit, { invalidateForUser: () => undefined }, new MessagesSafetyService(prisma, audit, { capture: () => undefined }), scope);
    actions = new MessageActionsService(prisma, chat, audit);
    inbox = new MessagingInboxService(prisma, chat, scope);
  }, 120_000);
  afterAll(async () => { process.stdout.write(`\nLOLIVE-BEGIN\n${out.join('\n')}\nLOLIVE-END\n`); await prisma.$disconnect(); });
  beforeEach(async () => { await prisma.coachingSession.deleteMany({ where: { coach_id: C } }); await prisma.coachMessage.deleteMany({ where: { coach_id: C } }); });

  it('reads of a page of 30', async () => {
    for (let i = 0; i < 30; i++) await chat.sendAsCoach(C, A, `Message ${i}`);
    const none = (await page()).selects;
    const first = await offer(A, [day(3), day(4), day(5)]);
    await offer(A, [day(6)]);
    await offer(A, [day(7), day(8)]);
    const three = (await page()).selects;
    const s = await tap(A, first, day(4));
    const booked = await page();
    out.push(`page of 30: none=${none} three=${three} booked=${booked.selects}; session=${s.status}`);
    out.push(`body:\n${first.body}`);
    out.push(`booked view: ${JSON.stringify(booked.rows.find((r) => r.id === first.id).card.snapshot)}`);
    const box = await inbox.inboxForCoach(C, {});
    out.push(`list of chats after the booking: ${JSON.stringify(box.items[0].last_message)}`);
    expect([none, three, booked.selects]).toEqual([7, 13, 14]);
  });

  it('two different times of one offer in the same moment, 25 rounds: one session, the other tap refused', async () => {
    const seen = {};
    for (let i = 0; i < 25; i++) {
      await prisma.coachingSession.deleteMany({ where: { coach_id: C } });
      const o = await offer(A, [day(10, 1 + (i % 20)), day(11, 1 + (i % 20))]);
      const r = await Promise.allSettled([tap(A, o, day(10, 1 + (i % 20))), tap(A, o, day(11, 1 + (i % 20)))]);
      const k = r.map((x) => code(x) ?? 'booked').sort().join('+');
      seen[k] = (seen[k] ?? 0) + 1;
      expect(await prisma.coachingSession.count({ where: { coach_id: C } })).toBe(1);
    }
    out.push(`two times at once: ${JSON.stringify(seen)}`);
    expect(seen).toEqual({ 'OFFER_UNAVAILABLE+booked': 25 });
  });

  it('one key, six requests at once: one message, one card, one ping', async () => {
    pings.length = 0;
    const key = randomUUID();
    const r = await Promise.allSettled(Array.from({ length: 6 }, () => offer(A, [day(12)], key)));
    expect(r.map(code)).toEqual(Array(6).fill(null));
    expect(new Set(r.map((x) => x.value.id)).size).toBe(1);
    expect(await prisma.coachMessage.count({ where: { coach_id: C } })).toBe(1);
    expect(await prisma.coachMessageCard.count({ where: { card_type: 'time_offer' } })).toBe(1);
    out.push(`one key six times: pings=${pings.filter((p) => p === 'new-message').length}`);
    expect(pings.filter((p) => p === 'new-message')).toHaveLength(1);
  });

  it('a welcome call offered twice, both tapped at once: one call', async () => {
    const [a, b] = [await offer(A, [day(13)], undefined, W), await offer(A, [day(14)], undefined, W)];
    const r = await Promise.allSettled([tap(A, a, day(13), W), tap(A, b, day(14), W)]);
    out.push(`two welcome offers at once: ${r.map((x) => code(x) ?? 'booked')}`);
    expect(await prisma.coachingSession.count({ where: { coach_id: C } })).toBe(1);
  });

  it('booked, moved, canceled, deleted: both sides read the same', async () => {
    const o = await offer(A, [day(3), day(4), day(5)]);
    const s = await tap(A, o, day(4));
    const both = async () => {
      const c = (await chat.listThreadForCoach(C, A, {})).find((r) => r.id === o.id);
      const l = (await chat.listThreadForClient(A, {})).find((r) => r.id === o.id);
      expect(JSON.stringify(l.card)).toBe(JSON.stringify(c.card));
      return l.card && `${l.card.snapshot.times.map((t) => t.state)} ${JSON.stringify(l.card.snapshot.booked)}`;
    };
    out.push(`booked: ${await both()}`);
    await svc.rescheduleSession(actor(A), s.id, { start_at: day(6), end_at: new Date(Date.parse(day(6)) + 1_800_000).toISOString() });
    out.push(`moved by the client: ${await both()}`);
    await svc.approveSession(actor(C), s.id);
    await svc.cancelSession(actor(A), s.id, {});
    out.push(`canceled: ${await both()}`);
    const again = await Promise.allSettled([tap(A, o, day(4)), tap(A, o, day(5))]);
    out.push(`taps after the cancel: ${again.map(code)}`);
    await actions.delete({ coachId: C, clientId: A, actorId: C, actorSide: 'coach', otherPartyId: A }, o.id);
    out.push(`deleted: ${await both()}`);
    out.push(`notices to the client and the coach: ${notes.slice(-6).map((n) => `[${n.user_id === A ? 'client' : 'coach'}] ${n.title}: ${n.body}`).join(' / ')}`);
  });
});
