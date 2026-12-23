import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import type { CoachingSession, Prisma, SessionType } from '@prisma/client';
import { z } from 'zod';
import { notInBlockWith } from '../messaging/block-pair';
import { formatWhen } from '../notifications/emitters/booking.emitter';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import { PrismaService } from '../prisma.service';
import type { RequestSessionDto } from './dto/scheduling.dto';
import { SchedulingAccessService } from './scheduling-access.service';
import { SchedulingOpenSlotsService } from './scheduling-open-slots.service';
import {
  OCCUPYING_SESSION_STATUSES,
  SchedulingErrorCode,
  isLapsedRequest,
  outsideBookingWindow,
  schedulingError,
} from './scheduling.types';
import type { ActorContext } from './scheduling.types';

/**
 * OFFER-TIMES-BE (#K5-COACHBOOK option 1): a coach offers a client up to three
 * open times in one message, and the client books one of them.
 *
 * The carrier is a normal coach message whose text says it all, and beside it
 * one coach_message_cards row (card_type `time_offer`, ref_id = SessionType).
 * What the row stores never leaves the server: a phone gets TimeOfferView,
 * which says for each time whether a booking would accept it NOW, by the check
 * the booking itself runs. No call link is ever in a card or a line.
 */
export const TIME_OFFER_CARD_TYPE = 'time_offer';
const MAX_OFFERED_TIMES = 3;

const text = z.string().min(1);
const isoStart = z
  .string()
  .refine((s) => !Number.isNaN(Date.parse(s)) && new Date(s).toISOString() === s);
const storedTimeOffer = z
  .object({
    // Whose calendar it is: the coach who sent it, not the head coach of the chat.
    coach_id: text,
    session_type_id: text,
    title: text,
    duration_minutes: z.number().int().positive(),
    coach_timezone: text,
    times: z.array(isoStart).min(1).max(MAX_OFFERED_TIMES),
    booked: z.object({ session_id: text, start_at: text }).strict().nullable(),
  })
  .strict()
  .refine(({ times }) => times.every((t, i) => i === 0 || t > times[i - 1]))
  .refine(({ times, booked }) => !booked || times.includes(booked.start_at));
export type StoredTimeOffer = z.infer<typeof storedTimeOffer>;

export type TimeOfferView = Omit<StoredTimeOffer, 'times' | 'booked'> & {
  /** Hours before the start at which the client's own changes lock; null when no time is open. */
  cancel_notice_hours: number | null;
  times: { start_at: string; end_at: string; state: 'open' | 'gone' | 'past' }[];
  booked: { session_id: string; start_at: string; end_at: string; status: string } | null;
};

type Tx = Prisma.TransactionClient;
type Card = { card_type: string; snapshot: Prisma.JsonValue };
type Chat = { coachId: string; clientId: string };

const logger = new Logger('TimeOffer');
const endOf = (start: string, minutes: number) => new Date(Date.parse(start) + minutes * 60_000);

/** The stored offer of a message, or null when it has none or it is damaged. */
function readTimeOffer(messageId: string, card: Card | null): StoredTimeOffer | null {
  if (card?.card_type !== TIME_OFFER_CARD_TYPE) return null;
  const { data } = storedTimeOffer.safeParse(card.snapshot);
  if (!data) logger.warn(`time offer card unreadable: message=${messageId}`);
  return data ?? null;
}

/** The message's own text, in the reader's zone: true and complete without the card. */
function timeOfferLine(offer: StoredTimeOffer, timeZone: string): string {
  const one = offer.times.length === 1;
  return [
    `${one ? 'An open time' : 'Open times'} for ${offer.title}, ${offer.duration_minutes} minutes:`,
    ...offer.times.map((t) => formatWhen(new Date(t), timeZone)),
    one ? 'Book it in Calendar.' : 'Book one of them in Calendar.',
  ].join('\n');
}

const offerUnavailable = () =>
  new ConflictException(
    schedulingError(
      SchedulingErrorCode.OFFER_UNAVAILABLE,
      'These times are no longer on offer. Pick a time in Calendar, or message your coach.',
    ),
  );

/**
 * The offer a booking names, read under the lock of that coach's calendar
 * (null: it names none). It must come from this coach to this client and hold
 * this kind, length and start; everything else is one answer, so that nobody
 * learns whether a message exists. `session`: this very tap already made it.
 */
export async function takeOffer(
  tx: Tx,
  clientId: string,
  dto: RequestSessionDto,
  start: Date,
  end: Date,
) {
  if (!dto.offer_message_id) return null;
  const message = await tx.coachMessage.findFirst({
    where: {
      id: dto.offer_message_id,
      client_id: clientId,
      sender_id: dto.coach_id,
      deleted_at: null,
      // A block closes the chat, and an old yes must not outlive it.
      sender: notInBlockWith(clientId),
      coach: notInBlockWith(clientId),
    },
    select: { id: true, coach_id: true, card: { select: { card_type: true, snapshot: true } } },
  });
  const stored = message && readTimeOffer(message.id, message.card);
  const startAt = start.toISOString();
  if (
    !stored ||
    stored.coach_id !== dto.coach_id ||
    stored.session_type_id !== dto.session_type_id ||
    !stored.times.includes(startAt) ||
    endOf(startAt, stored.duration_minutes).getTime() !== end.getTime()
  ) {
    throw offerUnavailable();
  }
  const offer = { message_id: message.id, chat_coach_id: message.coach_id, stored };
  if (!stored.booked) return { ...offer, session: null };
  const session = await tx.coachingSession.findFirst({
    where: {
      id: stored.booked.session_id,
      client_id: clientId,
      status: { in: [...OCCUPYING_SESSION_STATUSES] },
    },
  });
  if (stored.booked.start_at !== startAt || !session || isLapsedRequest(session)) {
    throw offerUnavailable();
  }
  return { ...offer, session };
}

/** Mark the offer in the booking's own transaction; a message deleted since undoes both. */
export async function markOfferBooked(
  tx: Tx,
  offer: { message_id: string; stored: StoredTimeOffer },
  session: CoachingSession,
): Promise<void> {
  const booked = { session_id: session.id, start_at: session.start_at.toISOString() };
  const { count } = await tx.coachMessageCard.updateMany({
    where: { message_id: offer.message_id, card_type: TIME_OFFER_CARD_TYPE },
    data: { snapshot: { ...offer.stored, booked } },
  });
  if (count !== 1) throw offerUnavailable();
}

/** True when this client has a welcome call with this coach still ahead (one per client). */
export async function hasWelcomeCallAhead(
  db: Pick<Tx, 'coachingSession'>,
  coachId: string,
  clientId: string,
  now: Date,
): Promise<boolean> {
  const welcome = await db.coachingSession.findFirst({
    where: {
      coach_id: coachId,
      client_id: clientId,
      status: { in: [...OCCUPYING_SESSION_STATUSES] },
      end_at: { gt: now },
      session_type: { is: { is_welcome: true } },
    },
    select: { id: true },
  });
  return welcome !== null;
}

type Calendar = Awaited<ReturnType<TimeOffersService['look']>>;

function viewOf(
  { times, booked, ...same }: StoredTimeOffer,
  now: Date,
  calendar: Calendar | undefined,
  session: CoachingSession | undefined,
): TimeOfferView {
  const minutes = same.duration_minutes;
  const end = (t: string) => endOf(t, minutes).toISOString();
  const open = booked || calendar?.minutes !== minutes ? undefined : calendar;
  const states = times.map((t) => {
    if (new Date(t) <= now) return 'past';
    return open && !open.refusalOf(t) ? 'open' : 'gone';
  });
  return {
    ...same,
    cancel_notice_hours: open && states.includes('open') ? open.cancelNoticeHours : null,
    times: times.map((t, i) => ({ start_at: t, end_at: end(t), state: states[i] })),
    // The session as it stands now; one that is not there any more reads as canceled.
    booked: booked && {
      session_id: booked.session_id,
      start_at: session?.start_at.toISOString() ?? booked.start_at,
      end_at: session?.end_at.toISOString() ?? end(booked.start_at),
      status: !session ? 'canceled' : isLapsedRequest(session, now) ? 'expired' : session.status,
    },
  };
}

@Injectable()
export class TimeOffersService {
  private readonly access: SchedulingAccessService;
  private readonly openSlots: SchedulingOpenSlotsService;

  constructor(
    private readonly prisma: PrismaService,
    @Optional() access?: SchedulingAccessService,
    @Optional() openSlots?: SchedulingOpenSlotsService,
  ) {
    this.access = access ?? new SchedulingAccessService(prisma);
    this.openSlots = openSlots ?? new SchedulingOpenSlotsService(prisma, this.access);
  }

  /**
   * Check an offer and make its text and its card. One start that the client
   * could not book now refuses them all, with that booking's code and the start.
   */
  async prepare(
    caller: { id: string; role: string },
    chat: Chat,
    input: { session_type_id: string; starts: string[] },
  ) {
    const client = clientOf(chat);
    const bookable = caller.role === 'coach' ? await this.access.bookableCoachIds(client) : [];
    if (!bookable.includes(caller.id)) {
      throw new ForbiddenException(
        schedulingError(
          SchedulingErrorCode.COACH_NOT_BOOKABLE,
          'This client cannot book sessions with you, so these times were not sent.',
        ),
      );
    }
    const type = await this.openSlots.resolveBookableType(caller.id, input.session_type_id);
    const starts = [...new Set(input.starts.map((s) => Date.parse(s)))].sort((a, b) => a - b);
    if (
      starts.length < 1 ||
      starts.length > MAX_OFFERED_TIMES ||
      starts.length !== input.starts.length ||
      starts.some((ms) => ms % 60_000 !== 0) // whole minutes; also a start no date can hold
    ) {
      throw new BadRequestException(
        schedulingError(SchedulingErrorCode.INVALID_TIME, 'Pick one to three different times.'),
      );
    }
    const times = starts.map((ms) => new Date(ms).toISOString());
    const calendar = await this.look(type, times, client.id, new Date());
    for (const start_at of times) {
      const code = calendar.refusalOf(start_at);
      if (!code) continue;
      const message = 'That time is no longer open in your calendar. Pick another one.';
      const answer = { ...schedulingError(code, message), start_at };
      throw code === SchedulingErrorCode.SLOT_TAKEN || code === SchedulingErrorCode.SLOT_UNAVAILABLE
        ? new ConflictException(answer)
        : new BadRequestException(answer);
    }
    if (calendar.welcomeAhead) {
      throw new ConflictException(
        schedulingError(
          SchedulingErrorCode.WELCOME_ALREADY_BOOKED,
          'This client already has a welcome call booked. Pick another appointment type.',
        ),
      );
    }
    const snapshot: StoredTimeOffer = {
      coach_id: caller.id,
      session_type_id: type.id,
      title: type.name,
      duration_minutes: type.duration_minutes,
      coach_timezone: calendar.timezone,
      times,
      booked: null,
    };
    const zone = await resolveRecipientTimeZone(this.prisma, client.id);
    return {
      body: timeOfferLine(snapshot, zone ?? calendar.timezone),
      card: { card_type: TIME_OFFER_CARD_TYPE, ref_id: type.id, snapshot },
    };
  }

  /**
   * The view of every offer among these messages of one chat, by message id; a
   * message without a readable offer is not in the answer. The reads do not
   * grow with the number of cards: one for the booked sessions and, for the
   * offers with a start still ahead, five per coach and kind (six for a welcome
   * kind), and two when one of those coaches is not the head coach of the chat.
   */
  async views(
    chat: Chat,
    rows: readonly { id: string; card: Card | null }[],
  ): Promise<Map<string, TimeOfferView>> {
    const now = new Date();
    const offers = rows.flatMap(({ id, card }) => {
      const offer = readTimeOffer(id, card);
      return offer ? [{ id, offer }] : [];
    });
    if (offers.length === 0) return new Map();
    const ids = offers.flatMap(({ offer }) => offer.booked?.session_id ?? []);
    const sessions = ids.length
      ? await this.prisma.coachingSession.findMany({ where: { id: { in: ids } } })
      : [];

    const kindOf = (o: StoredTimeOffer) => `${o.coach_id} ${o.session_type_id}`;
    const kinds = new Map<string, StoredTimeOffer & { ahead: string[] }>();
    for (const { offer } of offers) {
      const ahead = offer.booked ? [] : offer.times.filter((t) => new Date(t) > now);
      if (ahead.length === 0) continue;
      ahead.push(...(kinds.get(kindOf(offer))?.ahead ?? []));
      kinds.set(kindOf(offer), { ...offer, ahead: ahead.sort() });
    }
    const bookable = [...kinds.values()].some((k) => k.coach_id !== chat.coachId)
      ? await this.access.bookableCoachIds(clientOf(chat))
      : [chat.coachId];
    const calendars = new Map<string, Calendar>();
    await Promise.all(
      [...kinds].map(async ([key, kind]) => {
        if (!bookable.includes(kind.coach_id)) return;
        const calendar = await this.calendarNow(kind, chat.clientId, now);
        if (calendar) calendars.set(key, calendar);
      }),
    );
    return new Map(
      offers.map(({ id, offer }) => {
        const session = sessions.find((s) => s.id === offer.booked?.session_id);
        return [id, viewOf(offer, now, calendars.get(kindOf(offer)), session)];
      }),
    );
  }

  /** The calendar of a kind, or null when this client can book nothing of it. */
  private async calendarNow(
    kind: { coach_id: string; session_type_id: string; ahead: string[] },
    clientId: string,
    now: Date,
  ) {
    try {
      const type = await this.openSlots.resolveBookableType(kind.coach_id, kind.session_type_id);
      const calendar = await this.look(type, kind.ahead, clientId, now);
      return calendar.welcomeAhead ? null : calendar;
    } catch (err) {
      // The kind was closed, or the coach is no longer one: a booking says so too.
      if (err instanceof BadRequestException || err instanceof NotFoundException) return null;
      throw err;
    }
  }

  /** One look at a coach's calendar over these starts (in order) of one kind. */
  private async look(type: SessionType, starts: string[], clientId: string, now: Date) {
    const minutes = type.duration_minutes;
    const inputs = await this.openSlots.loadCalendarInputs(
      this.prisma,
      type.coach_id,
      new Date(starts[0]),
      endOf(starts[starts.length - 1], minutes),
      { sessionTypeId: type.id, excludeSessionId: null },
    );
    return {
      minutes,
      timezone: inputs.timezone,
      cancelNoticeHours: inputs.options.cancel_notice_hours,
      welcomeAhead:
        type.is_welcome && (await hasWelcomeCallAhead(this.prisma, type.coach_id, clientId, now)),
      /** The code a booking of this start would give now; null when it is open. */
      refusalOf: (startAt: string) => {
        const start = new Date(startAt);
        const end = endOf(startAt, minutes);
        const outside = outsideBookingWindow(start, now, inputs.options);
        if (outside) return outside;
        if (this.openSlots.verdictFor(inputs, start, end) === 'open') return null;
        return inputs.bookings.some((b) => b.start_at < end && b.end_at > start)
          ? SchedulingErrorCode.SLOT_TAKEN
          : SchedulingErrorCode.SLOT_UNAVAILABLE;
      },
    };
  }
}

/** The client of a chat, as the access rule reads a client who books. */
function clientOf(chat: Chat): ActorContext {
  return { id: chat.clientId, role: 'student', email: null, coach_id: chat.coachId };
}
