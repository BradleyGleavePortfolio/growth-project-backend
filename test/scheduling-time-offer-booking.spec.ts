/**
 * OFFER-TIMES-BE, the client's side: one of the offered times is booked on the
 * route that exists. The offer is the coach's yes, so the session is confirmed
 * at once; every other rule of a booking stands. What the view calls open a
 * booking accepts, and what it calls gone a booking refuses: one table, both
 * sides run. The races on real Postgres are in
 * test/scheduling-booking-concurrency.live.spec.ts.
 */
import { AuditAction } from '../src/audit/audit.service';
import { ClientEntitlementGuard } from '../src/common/guards/client-entitlement.guard';
import { NotificationKind } from '../src/notifications/notification-kind';
import { SchedulingController } from '../src/scheduling/scheduling.controller';
import {
  ANA,
  ASK,
  BEN,
  EARLIER,
  FRI_16Z,
  HEAD,
  INSTANT,
  NOW,
  OTHER,
  SECOND,
  SECOND_KIND,
  THU_18Z,
  TUE_10,
  WELCOME,
  cardOf,
  id,
  offerWorld,
  onMonday,
  plus,
  refusal,
  statesOf,
  viewOf,
  type OfferWorld,
  type Row,
} from './utils/time-offer-world';

const UNAVAILABLE = {
  status: 409,
  code: 'OFFER_UNAVAILABLE',
  message: 'These times are no longer on offer. Pick a time in Calendar, or message your coach.',
  details: {},
};

beforeEach(onMonday);
afterEach(() => jest.useRealTimers());

const quiet = (w: OfferWorld) => [
  w.db.sessions.length,
  w.notices.length,
  w.audits.length,
  w.pings.length,
];
const at = (start: string) => ({ start_at: new Date(start), end_at: new Date(plus(start, 30)) });
const options = (w: OfferWorld, set: Row) => {
  const coach = w.db.users.find((u) => u.id === HEAD);
  Object.assign(coach?.coach_profile ?? {}, set);
};
const busy = (w: OfferWorld, start: string, more: Row = {}) =>
  w.db.addSession({ id: id(90), coach_id: HEAD, status: 'scheduled', ...at(start), ...more });

describe('the client books one of the times', () => {
  it.each([
    ['a kind that waits for the yes', ASK, 'Video check-in'],
    ['a kind that is confirmed at once', INSTANT, 'Open call'],
  ])('%s: confirmed now, with three open requests standing', async (_kind, kind, title) => {
    const w = offerWorld();
    for (let n = 0; n < 3; n++) {
      const start = plus('2026-10-12T17:00:00.000Z', n * 60);
      busy(w, start, { id: id(91 + n), status: 'requested', client_id: ANA });
    }
    const sent = await w.send([TUE_10, THU_18Z, FRI_16Z], { session_type_id: kind });
    w.pings.length = 0;
    w.audits.length = 0;
    const session = await w.book(sent, THU_18Z);
    expect(session).toMatchObject({ status: 'scheduled', title, ...at(THU_18Z) });
    const row = w.db.sessions.find((s) => s.id === session.id);
    expect(row).toMatchObject({ client_id: ANA, session_type_id: kind, approved_at: NOW });
    expect(row?.request_expires_at).toBeNull();
    // Both hear what they hear for a kind that is confirmed at once.
    const told = w.notices.map((n) => [n.user_id, n.kind]);
    const all = [
      [ANA, NotificationKind.BOOKING_CONFIRMED],
      [HEAD, NotificationKind.BOOKING_CONFIRMED],
    ];
    if (kind === INSTANT) all.push([HEAD, NotificationKind.BOOKING_LINK_NEEDED]);
    expect(told).toEqual(all);
    expect(w.audits.filter((a) => a.action === AuditAction.SESSION_REQUESTED)).toMatchObject([
      { targetId: session.id, metadata: { offer_message_id: sent.id, auto_approved: true } },
    ]);
    expect(w.pings).toEqual([`thread-updated ${HEAD} ${ANA}`]);
    // Both read it as booked, and the other two are no longer offered.
    const now = await w.read(sent);
    expect(statesOf(now)).toEqual(['gone', 'gone', 'gone']);
    expect(viewOf(now)).toMatchObject({
      cancel_notice_hours: null,
      booked: {
        session_id: session.id,
        start_at: THU_18Z,
        end_at: plus(THU_18Z, 30),
        status: 'scheduled',
      },
    });
    const calendar = await w.scheduling.listUpcomingForActor(w.actor(HEAD));
    expect(calendar.find((s) => s.id === session.id)?.status).toBe('scheduled');
  });

  it('an offer of a second coach: that calendar, and the ping goes to the chat of the head coach', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10], { session_type_id: SECOND_KIND }, SECOND);
    w.pings.length = 0;
    expect(await w.book(sent, TUE_10)).toMatchObject({ coach_id: SECOND, status: 'scheduled' });
    expect(w.pings).toEqual([`thread-updated ${HEAD} ${ANA}`]);
  });

  it('without the field nothing changes: the same request waits for the coach', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    w.pings.length = 0;
    const session = await w.book(sent, TUE_10, { offer_message_id: undefined });
    expect(session).toMatchObject({ status: 'requested', title: 'Typed by the phone' });
    expect(w.audits[w.audits.length - 1].metadata).toEqual({
      ...{ start_at: TUE_10, end_at: plus(TUE_10, 30), session_type_id: ASK },
      auto_approved: false,
    });
    expect(w.pings).toEqual([]);
    // The time stands in the coach's calendar now, so the offer of it is gone.
    expect(viewOf(await w.read(sent))).toMatchObject({ booked: null });
    expect(statesOf(await w.read(sent))).toEqual(['gone']);
  });

  it('the plan gate stands in front of the whole controller', () => {
    expect(Reflect.getMetadata('__guards__', SchedulingController)).toContain(
      ClientEntitlementGuard,
    );
  });
});

describe('the same tap again', () => {
  it('answers the session it made: no second session, notice, audit row or ping', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10, THU_18Z]);
    const first = await w.book(sent, TUE_10);
    const before = quiet(w);
    expect((await w.book(sent, TUE_10)).id).toBe(first.id);
    // Three minutes before the start a new booking would be too late.
    jest.setSystemTime(new Date(plus(TUE_10, -3)));
    expect((await w.book(sent, TUE_10)).id).toBe(first.id);
    expect(quiet(w)).toEqual(before);
    const other = await w.send([THU_18Z]);
    jest.setSystemTime(new Date(plus(THU_18Z, -3)));
    expect(await refusal(w.book(other, THU_18Z))).toMatchObject({ code: 'SESSION_IN_PAST' });
  });

  it('two taps in the same moment: one session', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10, THU_18Z]);
    const both = await Promise.all([w.book(sent, TUE_10), w.book(sent, TUE_10)]);
    expect(both[1].id).toBe(both[0].id);
    expect(w.db.sessions).toHaveLength(1);
    expect(w.notices).toHaveLength(2);
  });

  it('a canceled session is not answered again, and the offer stays used', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10, THU_18Z]);
    const session = await w.book(sent, TUE_10);
    jest.setSystemTime(new Date(plus(NOW.toISOString(), 1)));
    await w.scheduling.cancelSession(w.actor(HEAD), session.id, {});
    expect(await refusal(w.book(sent, TUE_10))).toEqual(UNAVAILABLE);
    expect(await refusal(w.book(sent, THU_18Z))).toEqual(UNAVAILABLE);
    expect(viewOf(await w.read(sent)).booked).toMatchObject({ status: 'canceled' });
  });
});

describe('the same tap after the session became a request that nobody answered in time', () => {
  it('is refused: that session holds no time any more', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    await w.book(sent, TUE_10);
    const waiting = { status: 'requested', request_expires_at: new Date(plus(TUE_10, -60)) };
    w.db.sessions = w.db.sessions.map((s) => ({ ...s, ...waiting }));
    jest.setSystemTime(new Date(plus(TUE_10, -90)));
    await expect(w.book(sent, TUE_10)).resolves.toMatchObject({ status: 'requested' });
    jest.setSystemTime(new Date(plus(TUE_10, -30)));
    expect(await refusal(w.book(sent, TUE_10))).toEqual(UNAVAILABLE);
  });
});

describe('one answer for every offer that cannot be used', () => {
  const setCard = (w: OfferWorld, set: Row) => {
    w.db.cards = w.db.cards.map((c) => ({ ...c, ...set }));
  };
  it.each<[string, (w: OfferWorld, sent: Row) => Promise<unknown>]>([
    [
      'a second time of a used offer',
      async (w, sent) => {
        await w.book(sent, THU_18Z);
        return w.book(sent, TUE_10);
      },
    ],
    ['the offer of another client', (w, sent) => w.book(sent, TUE_10, {}, BEN)],
    ['an id that is no message', (w, sent) => w.book(sent, TUE_10, { offer_message_id: id(77) })],
    [
      'a message of the client',
      async (w, sent) => {
        const own = await w.client.send(w.req(ANA), { body: 'Hi' });
        return w.book(sent, TUE_10, { offer_message_id: own.id });
      },
    ],
    [
      'a normal message of the coach',
      async (w, sent) => {
        const plain = await w.coach.send(w.req(HEAD), ANA, { body: 'Hi' });
        return w.book(sent, TUE_10, { offer_message_id: plain.id });
      },
    ],
    [
      'a deleted message',
      async (w, sent) => {
        const thread = await w.messaging.resolveThreadForCoach(HEAD, ANA);
        await w.actions.delete(thread, String(sent.id));
        return w.book(sent, TUE_10);
      },
    ],
    ['a start that was not offered', (w, sent) => w.book(sent, FRI_16Z)],
    ['another length', (w, sent) => w.book(sent, TUE_10, { end_at: plus(TUE_10, 60) })],
    ['another kind of the coach', (w, sent) => w.book(sent, TUE_10, { session_type_id: INSTANT })],
    [
      'the calendar of another coach of the team',
      (w, sent) => w.book(sent, TUE_10, { coach_id: SECOND, session_type_id: SECOND_KIND }),
    ],
    [
      'an offer of a coach who blocked the client since',
      (w, sent) => {
        w.db.blocks = [{ blocker_id: HEAD, blocked_id: ANA }];
        return w.book(sent, TUE_10);
      },
    ],
    [
      'an offer of a coach the client blocked since',
      (w, sent) => {
        w.db.blocks = [{ blocker_id: ANA, blocked_id: HEAD }];
        return w.book(sent, TUE_10);
      },
    ],
    // The next three hold one at a time: every other mark still says yes.
    [
      'a deleted message whose card still stands',
      (w, sent) => {
        w.db.messages = w.db.messages.map((m) => ({ ...m, deleted_at: NOW }));
        return w.book(sent, TUE_10);
      },
    ],
    [
      'a message that someone else sent',
      (w, sent) => {
        w.db.messages = w.db.messages.map((m) => ({ ...m, sender_id: SECOND }));
        return w.book(sent, TUE_10);
      },
    ],
    [
      'a card that names another coach',
      (w, sent) => {
        setCard(w, { snapshot: { ...(w.db.cards[0].snapshot as Row), coach_id: SECOND } });
        return w.book(sent, TUE_10);
      },
    ],
    [
      'a card of another type',
      async (w, sent) => {
        setCard(w, { card_type: 'booking' });
        return w.book(sent, TUE_10);
      },
    ],
    [
      'a damaged card',
      async (w, sent) => {
        setCard(w, { snapshot: { times: [TUE_10] } });
        return w.book(sent, TUE_10);
      },
    ],
  ])('%s', async (_what, tap) => {
    const w = offerWorld();
    const sent = await w.send([TUE_10, THU_18Z]);
    expect(await refusal(tap(w, sent))).toEqual(UNAVAILABLE);
    // Never a silent fall back to a request.
    expect(w.db.sessions.filter((s) => s.status === 'requested')).toEqual([]);
  });

  it('the offer of a second coach: a block with that coach, or with the head coach whose chat it is', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10], { session_type_id: SECOND_KIND }, SECOND);
    for (const blocker_id of [SECOND, HEAD]) {
      w.db.blocks = [{ blocker_id, blocked_id: ANA }];
      expect(await refusal(w.book(sent, TUE_10))).toEqual(UNAVAILABLE);
    }
    // A block between two other people changes nothing.
    w.db.blocks = [{ blocker_id: BEN, blocked_id: HEAD }];
    expect(await w.book(sent, TUE_10)).toMatchObject({ coach_id: SECOND, status: 'scheduled' });
  });

  it('the coach deletes it between the read and the mark: no session stays', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    const before = quiet(w);
    w.db.beforeMark = () => {
      w.db.cards = [];
    };
    expect(await refusal(w.book(sent, TUE_10))).toEqual(UNAVAILABLE);
    expect(quiet(w)).toEqual(before);
  });
});

describe('what the view calls open a booking accepts, what it calls gone it refuses', () => {
  const profile = (set: Row) => (w: OfferWorld) => options(w, set);
  const kind = (set: Row) => (w: OfferWorld) =>
    w.db.sessionType.update({ where: { id: ASK }, data: set });
  const user = (who: string, set: Row) => (w: OfferWorld) => {
    const row = w.db.users.find((u) => u.id === who);
    Object.assign(row ?? {}, set);
  };
  const block = { coach_id: HEAD, date: '2026-10-06', kind: 'block' as const };
  it.each<[string, string, string, (w: OfferWorld) => unknown, string?]>([
    ['nothing changed', 'open', 'scheduled', () => {}],
    ['the end of a neighbour is the start', 'open', 'scheduled', (w) => busy(w, plus(TUE_10, -30))],
    [
      'a request on it ran out',
      'open',
      'scheduled',
      (w) => busy(w, TUE_10, { status: 'requested', request_expires_at: NOW }),
    ],
    [
      'one short of a full day',
      'open',
      'scheduled',
      (w) => {
        options(w, { booking_daily_max: 2 });
        busy(w, plus(TUE_10, 120));
      },
    ],
    [
      'a day off',
      'gone',
      'SLOT_UNAVAILABLE',
      (w) => w.db.addOverride({ ...block, start_minute: null, end_minute: null }),
    ],
    [
      'an hour off',
      'gone',
      'SLOT_UNAVAILABLE',
      (w) => w.db.addOverride({ ...block, start_minute: 10 * 60 + 15, end_minute: 11 * 60 }),
    ],
    [
      'other weekly hours',
      'gone',
      'SLOT_UNAVAILABLE',
      (w) => {
        w.db.availability = [];
      },
    ],
    [
      'hours for another kind only',
      'gone',
      'SLOT_UNAVAILABLE',
      (w) => {
        for (const a of w.db.availability) a.session_type_id = INSTANT;
      },
    ],
    ['another session there', 'gone', 'SLOT_TAKEN', (w) => busy(w, plus(TUE_10, 15))],
    [
      'a full day',
      'gone',
      'SLOT_UNAVAILABLE',
      (w) => {
        options(w, { booking_daily_max: 1 });
        busy(w, plus(TUE_10, 120));
      },
    ],
    [
      'a buffer',
      'gone',
      'SLOT_UNAVAILABLE',
      (w) => {
        options(w, { booking_buffer_after_min: 15 });
        busy(w, plus(TUE_10, 30));
      },
    ],
    ['a longer notice', 'gone', 'SESSION_IN_PAST', profile({ booking_min_notice_minutes: 1621 })],
    ['a shorter window', 'gone', 'BEYOND_BOOKING_HORIZON', profile({ booking_window_days: 1 })],
    ['the kind closed', 'gone', 'SESSION_TYPE_UNAVAILABLE', kind({ archived_at: NOW })],
    ['the kind longer now', 'gone', 'DURATION_MISMATCH', kind({ duration_minutes: 45 })],
    ['the start has come', 'past', 'SESSION_IN_PAST', () => jest.setSystemTime(new Date(TUE_10))],
    [
      'a minute before it',
      'gone',
      'SESSION_IN_PAST',
      () => jest.setSystemTime(new Date(plus(TUE_10, -1))),
    ],
    ['a coach who stopped', 'gone', 'COACH_NOT_FOUND', user(HEAD, { role: 'student' })],
    [
      'another second coach now',
      'gone',
      'COACH_NOT_BOOKABLE',
      (w) => {
        w.db.subAssignments = w.db.subAssignments.filter((s) => s.sub_coach_id === EARLIER);
      },
      SECOND,
    ],
    [
      'the seat of the second coach is gone',
      'gone',
      'COACH_NOT_BOOKABLE',
      (w) => {
        for (const t of w.db.teamAssignments) t.archived_at = NOW;
      },
      SECOND,
    ],
  ])('%s: %s, and a booking says %s', async (_rule, state, says, change, who = HEAD) => {
    const w = offerWorld();
    const session_type_id = who === HEAD ? ASK : SECOND_KIND;
    const sent = await w.send([TUE_10], { session_type_id }, who);
    await change(w);
    const read: Row = { ...(await w.client.listThread(w.req(ANA), {}))[0] };
    expect(statesOf(read)).toEqual([state]);
    expect(viewOf(read).cancel_notice_hours).toBe(state === 'open' ? 24 : null);
    if (state === 'open') {
      expect((await w.book(sent, TUE_10)).status).toBe(says);
    } else {
      expect((await refusal(w.book(sent, TUE_10))).code).toBe(says);
      expect(viewOf(await w.read(sent)).booked).toBeNull();
    }
  });

  it('a welcome call that is coming: gone, and WELCOME_ALREADY_BOOKED', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10], { session_type_id: WELCOME });
    const own = { offer_message_id: undefined };
    await w.book(sent, THU_18Z, own);
    expect(statesOf(await w.read(sent))).toEqual(['gone']);
    expect(await refusal(w.book(sent, TUE_10))).toMatchObject({ code: 'WELCOME_ALREADY_BOOKED' });
  });

  it('too late comes before a welcome call that is coming, as without an offer', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10], { session_type_id: WELCOME });
    const own = { offer_message_id: undefined };
    await w.book(sent, THU_18Z, own);
    jest.setSystemTime(new Date(plus(TUE_10, -3)));
    for (const more of [{}, own]) {
      expect(await refusal(w.book(sent, TUE_10, more))).toMatchObject({ code: 'SESSION_IN_PAST' });
    }
  });

  it('a client who changed coach cannot book the old offer', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    await user(ANA, { coach_id: OTHER })(w);
    expect(await refusal(w.book(sent, TUE_10))).toMatchObject({ code: 'COACH_NOT_BOOKABLE' });
    expect(w.db.sessions).toEqual([]);
  });
});

describe('a booked offer shows the session as it is now', () => {
  it('moved by the client: the new time, waiting for the coach again', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10, THU_18Z]);
    const session = await w.book(sent, THU_18Z);
    jest.setSystemTime(new Date(plus(NOW.toISOString(), 1)));
    const to = { start_at: FRI_16Z, end_at: plus(FRI_16Z, 30) };
    await w.scheduling.rescheduleSession(w.actor(ANA), session.id, to);
    const booked = { session_id: session.id, ...to };
    expect(viewOf(await w.read(sent)).booked).toEqual({ ...booked, status: 'requested' });
    // Nobody answered in time: the same word the calendar uses.
    jest.setSystemTime(new Date(plus(NOW.toISOString(), 49 * 60)));
    expect(viewOf(await w.read(sent)).booked).toEqual({ ...booked, status: 'expired' });
  });

  it('its other times stay gone beside an open offer of the same kind', async () => {
    const w = offerWorld();
    const used = await w.send([TUE_10, THU_18Z]);
    await w.book(used, TUE_10);
    const open = await w.send([THU_18Z]);
    const rows = [await w.read(used), await w.read(open)];
    expect(rows.map(statesOf)).toEqual([['gone', 'gone'], ['open']]);
    expect(rows.map((r) => viewOf(r).cancel_notice_hours)).toEqual([null, 24]);
  });

  it('a session that is not there any more reads as canceled, at the booked time', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    const session = await w.book(sent, TUE_10);
    w.db.sessions = [];
    expect(viewOf(await w.read(sent)).booked).toEqual({
      session_id: session.id,
      start_at: TUE_10,
      end_at: plus(TUE_10, 30),
      status: 'canceled',
    });
  });
});

it('the switch for the phone: booking options say that times can be offered', async () => {
  const w = offerWorld();
  const view = await w.scheduling.getMyBookingOptions(w.actor(HEAD));
  expect(view).toMatchObject({ coach_id: HEAD, can_offer_times: true });
  expect(cardOf({ card: null })).toEqual({});
});
