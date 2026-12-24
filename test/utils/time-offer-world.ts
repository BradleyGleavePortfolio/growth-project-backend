/**
 * OFFER-TIMES-BE: the chat and the calendar over ONE in-memory store. The real
 * controllers, ValidationPipe options (src/main.ts), MessagingService,
 * MessageActionsService and scheduling services run on SchedulingFakeDb plus
 * the two message tables, so a test can be the coach and then the client.
 */
import 'reflect-metadata';
import { HttpException, ValidationPipe } from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { AnalyticsService } from '../../src/analytics/analytics.service';
import { AuditService } from '../../src/audit/audit.service';
import type { AuthedRequest } from '../../src/auth/auth-request';
import { pickErrorDetails } from '../../src/filters/error-details';
import { MessagesSafetyService } from '../../src/messages-safety/messages-safety.service';
import { ClientMessagingController } from '../../src/messaging/client-messaging.controller';
import { CoachMessagingController } from '../../src/messaging/coach-messaging.controller';
import { MessageActionsService } from '../../src/messaging/message-actions.service';
import { MessagingInboxService } from '../../src/messaging/messaging-inbox.service';
import { MessagingService } from '../../src/messaging/messaging.service';
import { BookingEmitter } from '../../src/notifications/emitters/booking.emitter';
import { MessageReceivedEmitter } from '../../src/notifications/emitters/message-received.emitter';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { PtmService } from '../../src/ptm/ptm.service';
import { RequestSessionDto } from '../../src/scheduling/dto/scheduling.dto';
import { GoogleCalendarAdapter } from '../../src/scheduling/providers/google-calendar.adapter';
import { GoogleMeetAdapter } from '../../src/scheduling/providers/google-meet.adapter';
import { SchedulingProviderRegistry } from '../../src/scheduling/providers/scheduling-provider.registry';
import { StubCalendarAdapter } from '../../src/scheduling/providers/stub-calendar.adapter';
import { StubVideoAdapter } from '../../src/scheduling/providers/stub-video.adapter';
import { ZoomVideoAdapter } from '../../src/scheduling/providers/zoom-video.adapter';
import { SchedulingAccessService } from '../../src/scheduling/scheduling-access.service';
import { SchedulingOpenSlotsService } from '../../src/scheduling/scheduling-open-slots.service';
import { SchedulingSessionLifecycleService } from '../../src/scheduling/scheduling-session-lifecycle.service';
import { SchedulingService } from '../../src/scheduling/scheduling.service';
import type { ActorContext } from '../../src/scheduling/scheduling.types';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { SchedulingFakeDb, asPrisma } from './scheduling-fake-db';

export type Row = Record<string, unknown>;

export const id = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
export const HEAD = id(1);
/** On HEAD's team, the newest delegation of ANA, with a live seat. */
export const SECOND = id(2);
/** On HEAD's team, an older open delegation of ANA. */
export const EARLIER = id(3);
/** An open delegation of BEN and never a seat: may write, cannot be booked. */
export const SEATLESS = id(4);
export const OTHER = id(5);
export const OWNER = id(6);
export const ANA = id(11);
export const BEN = id(12);
export const CAM = id(13);
export const OWNED = id(14);

export const ASK = id(21); // waits for the coach's yes
export const INSTANT = id(22);
export const WELCOME = id(23);
export const CLOSED = id(24);
export const SECOND_KIND = id(25);
export const OTHER_KIND = id(26);
export const EARLIER_KIND = id(27);
export const SEATLESS_KIND = id(28);
export const OWNER_KIND = id(29);

export const CALL_LINK = 'https://meet.example.com/private-room';
/** Monday 2026-10-05, 08:00 in Los Angeles. Hours are Monday to Friday, 9 to 17. */
export const NOW = new Date('2026-10-05T15:00:00.000Z');
export const TUE_10 = '2026-10-06T17:00:00.000Z';
export const THU_18Z = '2026-10-08T18:00:00.000Z';
export const FRI_16Z = '2026-10-09T16:00:00.000Z';
export const plus = (iso: string, minutes: number) =>
  new Date(new Date(iso).getTime() + minutes * 60_000).toISOString();

const READS = ['findUnique', 'findFirst', 'findMany', 'count', 'findUniqueOrThrow'];
const MODELS = [
  'user',
  'sessionType',
  'coachAvailability',
  'coachAvailabilityOverride',
  'coachingSession',
  'subCoachAssignment',
  'teamSubCoachAssignment',
  'coachMessage',
  'coachMessageCard',
];

export class OfferDb extends SchedulingFakeDb {
  messages: Row[] = [];
  cards: Row[] = [];
  /** Rows of UserBlock, for a query that asks for a person "in no block with". */
  blocks: Array<{ blocker_id: string; blocked_id: string }> = [];
  /** Every read since the last reset, as "model.method". */
  reads: string[] = [];
  /** Runs once, just before the card of a booked offer is marked. */
  beforeMark: (() => void) | null = null;
  private made = 0;

  constructor() {
    super();
    Object.assign(this.user, {
      findFirst: async ({ where }: { where: Row }) => {
        await this.tick();
        return this.users.find((u) => this.matches(u, where, 'other')) ?? null;
      },
    });
    for (const model of MODELS) {
      const delegate: Record<string, (...args: unknown[]) => unknown> = Reflect.get(
        Object(this),
        model,
      );
      for (const op of READS.filter((name) => name in delegate)) {
        const read = delegate[op];
        delegate[op] = (...args: unknown[]) => {
          this.reads.push(`${model}.${op}`);
          return read(...args);
        };
      }
    }
    // A failed transaction leaves nothing behind (one at a time is enough here).
    const run = this.$transaction;
    this.$transaction = async (fn) => {
      const kept = [this.sessions, this.cards, this.messages].map((rows) => [...rows]);
      try {
        return await run(fn);
      } catch (err) {
        [this.sessions, this.cards, this.messages] = kept;
        throw err;
      }
    };
  }

  /** A message's `sender` or `coach` is a User filter: `none` of these blocks, either way. */
  protected matches(row: Row, where: Row | undefined, table: 'session' | 'other'): boolean {
    const { sender, coach, ...own } = where ?? {};
    const free = (userId: unknown, filter: unknown) => {
      if (filter === undefined) return true;
      const { blocks_set, blocks_received } = record(filter);
      const made = this.blocks.filter((b) => b.blocker_id === userId);
      const received = this.blocks.filter((b) => b.blocked_id === userId);
      return (
        !made.some((b) => this.matches(b, record(record(blocks_set).none), 'other')) &&
        !received.some((b) => this.matches(b, record(record(blocks_received).none), 'other'))
      );
    };
    if (!free(row.sender_id, sender) || !free(row.coach_id, coach)) return false;
    return super.matches(row, own, table);
  }

  /** The card of a message, with the asked columns only. */
  private cardFor(messageId: unknown, select: Row): Row | null {
    const card = this.cards.find((c) => c.message_id === messageId);
    return card ? Object.fromEntries(Object.keys(select).map((k) => [k, card[k]])) : null;
  }

  private shape(row: Row, include: Row | undefined): Row {
    const quoted = this.messages.find((m) => m.id === row.reply_to_id);
    return {
      ...row,
      ...(include?.card
        ? { card: this.cardFor(row.id, Reflect.get(Object(include.card), 'select')) }
        : {}),
      ...(include?.reply_to ? { reply_to: quoted ?? null } : {}),
    };
  }

  coachMessage = {
    findFirst: async ({ where, include, select }: { where: Row; include?: Row; select?: Row }) => {
      await this.tick();
      const row = this.messages.find((m) => this.matches(m, where, 'other'));
      return row ? this.shape(row, include ?? select) : null;
    },
    findMany: async ({ where, include, take }: { where: Row; include?: Row; take?: number }) => {
      await this.tick();
      const rows = this.messages.filter((m) => this.matches(m, where, 'other')).reverse();
      return rows.slice(0, take).map((m) => this.shape(m, include));
    },
    count: async ({ where }: { where: Row }) =>
      this.messages.filter((m) => this.matches(m, where, 'other')).length,
    groupBy: async () => [],
    create: async ({ data }: { data: Row & { card?: { create: Row } } }) => {
      await this.tick();
      const { card, ...fields } = data;
      const key = fields.client_message_id;
      const taken = (m: Row) => m.sender_id === fields.sender_id && m.client_message_id === key;
      if (key && this.messages.some(taken)) {
        throw new Prisma.PrismaClientKnownRequestError('dup', {
          code: 'P2002',
          clientVersion: 't',
        });
      }
      const row: Row = {
        id: id(1000 + ++this.made),
        client_message_id: null,
        reply_to_id: null,
        voice_url: null,
        created_at: new Date(),
        edited_at: null,
        deleted_at: null,
        pinned_at: null,
        read_at: null,
        ...fields,
      };
      this.messages.push(row);
      if (card) this.cards.push({ message_id: row.id, ref_id: null, ...card.create });
      return { ...row };
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      const rows = this.messages.filter((m) => this.matches(m, where, 'other'));
      for (const row of rows) Object.assign(row, data);
      return { count: rows.length };
    },
  };

  coachMessageCard = {
    findUnique: async ({ where, select }: { where: { message_id: string }; select: Row }) => {
      await this.tick();
      return this.cardFor(where.message_id, select);
    },
    updateMany: async ({ where, data }: { where: Row; data: Row }) => {
      this.beforeMark?.();
      this.beforeMark = null;
      let count = 0;
      this.cards = this.cards.map((c) => {
        if (!this.matches(c, where, 'other')) return c;
        count += 1;
        return { ...c, ...data };
      });
      return { count };
    },
    deleteMany: async ({ where }: { where: Row }) => {
      const before = this.cards.length;
      this.cards = this.cards.filter((c) => !this.matches(c, where, 'other'));
      return { count: before - this.cards.length };
    },
  };

  userBlock = { findMany: async () => [] };
  coachThreadState = { findMany: async () => [], findUnique: async () => null };
}

function seed(db: OfferDb): void {
  const coaches: Array<[string, string, string | null]> = [
    [HEAD, 'Coach Kim', null],
    [SECOND, 'Coach Lee', HEAD],
    [EARLIER, 'Coach Ray', HEAD],
    [SEATLESS, 'Coach Sol', HEAD],
    [OTHER, 'Coach Uma', null],
  ];
  for (const [who, name, head] of coaches) {
    db.addUser({ id: who, name, role: 'coach', coach_id: head });
    for (let day = 1; day <= 5; day++) db.addWindow(who, day, 9 * 60, 17 * 60);
  }
  db.addUser({ id: OWNER, name: 'Owner', role: 'owner' });
  db.addUser({ id: ANA, name: 'Ana', role: 'student', coach_id: HEAD });
  db.addUser({ id: BEN, name: 'Ben', role: 'student', coach_id: HEAD });
  db.addUser({ id: CAM, name: 'Cam', role: 'student', coach_id: HEAD });
  db.addUser({ id: OWNED, name: 'Dee', role: 'student', coach_id: OWNER });
  const kind = (typeId: string, coach_id: string, name: string, more: Row = {}) =>
    db.addSessionType({ id: typeId, coach_id, name, duration_minutes: 30, ...more });
  kind(ASK, HEAD, 'Video check-in', { default_meeting_url: CALL_LINK });
  kind(INSTANT, HEAD, 'Open call', { auto_approve: true });
  kind(WELCOME, HEAD, 'Welcome call', { is_welcome: true });
  kind(CLOSED, HEAD, 'Old call', { archived_at: new Date('2026-09-01T00:00:00Z') });
  kind(SECOND_KIND, SECOND, 'Form check');
  kind(EARLIER_KIND, EARLIER, 'Form check');
  kind(SEATLESS_KIND, SEATLESS, 'Form check');
  kind(OTHER_KIND, OTHER, 'Form check');
  kind(OWNER_KIND, OWNER, 'Form check');
  const delegate = (sub: string, client: string, on: string) =>
    db.subAssignments.push({
      id: `sa-${sub}`,
      head_coach_id: HEAD,
      sub_coach_id: sub,
      client_id: client,
      unassigned_at: null,
      assigned_at: new Date(on),
    });
  // Newest first: the store answers findFirst in this order.
  delegate(SECOND, ANA, '2026-09-20T00:00:00Z');
  delegate(EARLIER, ANA, '2026-09-01T00:00:00Z');
  delegate(SEATLESS, BEN, '2026-09-01T00:00:00Z');
  for (const sub of [SECOND, EARLIER]) {
    db.teamAssignments.push({
      id: `seat-${sub}`,
      head_coach_id: HEAD,
      sub_coach_id: sub,
      archived_at: null,
    });
  }
}

export interface Refusal {
  status: number;
  code: string;
  message: string;
  /** What HttpExceptionFilter lets through besides the envelope. */
  details: Row;
}

/** The refusal of a call, as a phone reads it. Throws when it was not refused. */
export async function refusal(p: Promise<unknown>): Promise<Refusal> {
  try {
    await p;
  } catch (err) {
    if (!(err instanceof HttpException)) throw err;
    const res = err.getResponse();
    const body: Row = typeof res === 'object' ? { ...res } : { message: res };
    const code = String(body.code ?? body.error);
    return {
      status: err.getStatus(),
      code,
      message: String(body.message),
      details: pickErrorDetails(err.getStatus(), code, body),
    };
  }
  throw new Error('expected a refusal');
}

export function offerWorld() {
  const db = new OfferDb();
  seed(db);
  const prisma = asPrisma(db);
  const dep = <T extends object>(cls: { prototype: T }, impl: object): T =>
    Object.assign(Object.create(cls.prototype) as T, impl);
  const pings: string[] = [];
  const notices: Row[] = [];
  const audits: Row[] = [];
  const pushes = jest.fn().mockResolvedValue(undefined);
  const blocked = { pair: false };
  const supabase = dep(SupabaseService, {
    pingChat: async (chat: { coachId: string; clientId: string }, event: string) => {
      pings.push(`${event} ${chat.coachId} ${chat.clientId}`);
    },
  });
  const audit = dep(AuditService, { write: async (row: Row) => void audits.push(row) });
  const notifications = dep(NotificationsService, {
    createNotification: async (row: Row) => ({ id: `n-${notices.push(row)}` }),
    getPreferences: async (user_id: string) => ({ user_id, booking_inapp: true, muted: false }),
    sendPush: async () => ({ code: 'queued', notBefore: new Date(0) }),
  });
  const access = new SchedulingAccessService(prisma);
  const openSlots = new SchedulingOpenSlotsService(prisma, access);
  const registry = new SchedulingProviderRegistry(
    new StubCalendarAdapter(),
    new GoogleCalendarAdapter(),
    new StubVideoAdapter(),
    new GoogleMeetAdapter(),
    new ZoomVideoAdapter(),
  );
  const emitter = new BookingEmitter(notifications, prisma);
  const lifecycle: SchedulingSessionLifecycleService = Reflect.construct(
    SchedulingSessionLifecycleService,
    [prisma, audit, registry, emitter, access, openSlots, supabase],
  );
  const scheduling = new SchedulingService(
    prisma,
    audit,
    registry,
    emitter,
    lifecycle,
    openSlots,
    undefined,
    access,
  );
  const messaging = new MessagingService(
    prisma,
    supabase,
    dep(AnalyticsService, { capture: jest.fn() }),
    dep(PtmService, { emit: jest.fn() }),
    dep(MessageReceivedEmitter, { emit: pushes }),
    audit,
    dep(ClientAIContextService, { invalidateForUser: jest.fn() }),
    dep(MessagesSafetyService, {
      getBlockedIdsFor: async () => [],
      isEitherSideBlocked: async () => blocked.pair,
    }),
    new SubCoachScopeService(prisma),
  );
  const actions = new MessageActionsService(prisma, messaging, audit);
  const inbox = new MessagingInboxService(prisma, messaging, new SubCoachScopeService(prisma));
  const coach = new CoachMessagingController(messaging, actions, inbox);
  const client = new ClientMessagingController(messaging, actions, inbox);
  const pipe = new ValidationPipe({ whitelist: true, forbidNonWhitelisted: true, transform: true });
  const roleOf = (who: string) => db.users.find((u) => u.id === who)?.role;
  const req = (who: string) => ({ user: { id: who, role: roleOf(who) } }) as AuthedRequest;
  const actor = (who: string): ActorContext => {
    const user = db.users.find((u) => u.id === who);
    const role = user?.role === 'coach' ? 'coach' : user?.role === 'owner' ? 'owner' : 'student';
    return { id: who, role, email: null, coach_id: user?.coach_id ? String(user.coach_id) : null };
  };
  let keys = 5000;
  const newKey = () => id(++keys);

  /** POST /coach/clients/:client_id/time-offers, body checked as on the wire. */
  const offer = async (who: string, to: string, body: Row, header?: string): Promise<Row> => {
    const types = Reflect.getMetadata('design:paramtypes', coach, 'sendTimeOffer');
    const checked = await pipe.transform(body, { type: 'body', metatype: types[2] });
    return Reflect.get(coach, 'sendTimeOffer').call(coach, req(who), to, checked, header);
  };
  const send = (starts: string[], more: Row = {}, who = HEAD, to = ANA) =>
    offer(who, to, { session_type_id: ASK, starts, client_message_id: newKey(), ...more });
  /** POST /scheduling/sessions for the start of an offer. */
  const book = async (message: Row, start: string, more: Row = {}, who = ANA) => {
    const view = viewOf(message);
    const body = {
      coach_id: view.coach_id,
      session_type_id: view.session_type_id,
      title: 'Typed by the phone',
      start_at: start,
      end_at: plus(start, Number(view.duration_minutes)),
      offer_message_id: message.id,
      ...more,
    };
    const dto = await pipe.transform(body, { type: 'body', metatype: RequestSessionDto });
    return scheduling.requestSession(actor(who), dto);
  };
  /** The message as the two people read it now; both must read the same card. */
  const read = async (message: Row, to = ANA, from = HEAD): Promise<Row> => {
    const mine = (rows: object[]): Row => ({
      ...rows.find((r) => 'id' in r && r.id === message.id),
    });
    const asCoach = mine(await coach.listThread(req(from), to, {}));
    const asClient = mine(await client.listThread(req(to), {}));
    expect(asClient.card).toEqual(asCoach.card);
    return asClient;
  };
  return {
    db,
    prisma,
    pings,
    notices,
    audits,
    pushes,
    blocked,
    scheduling,
    messaging,
    actions,
    inbox,
    coach,
    client,
    req,
    actor,
    newKey,
    offer,
    send,
    book,
    read,
  };
}

export type OfferWorld = ReturnType<typeof offerWorld>;

const record = (v: unknown): Row => (typeof v === 'object' && v !== null ? { ...v } : {});
export const cardOf = (message: Row): Row => record(message.card);
export const viewOf = (message: Row): Row => record(cardOf(message).snapshot);
export const statesOf = (message: Row): unknown[] => {
  const { times } = viewOf(message);
  return Array.isArray(times) ? times.map((t) => record(t).state) : [];
};

export function onMonday(): void {
  jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  jest.setSystemTime(NOW);
}
