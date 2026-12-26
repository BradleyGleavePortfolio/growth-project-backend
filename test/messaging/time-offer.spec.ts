/**
 * OFFER-TIMES-BE, the coach's side and the chat: one message carries up to
 * three open times. What is sent, who may send it, what is refused, what the
 * same key answers, and that every read gives the view and never the stored
 * form. Booking one of the times is in test/scheduling-time-offer-booking.spec.ts.
 */
import { Logger } from '@nestjs/common';
import { MessagingModule } from '../../src/messaging/messaging.module';
import { SchedulingModule } from '../../src/scheduling/scheduling.module';
import { CoachMessagingController } from '../../src/messaging/coach-messaging.controller';
import {
  ANA,
  ASK,
  BEN,
  CALL_LINK,
  CAM,
  CLOSED,
  EARLIER,
  EARLIER_KIND,
  FRI_16Z,
  HEAD,
  NOW,
  OTHER,
  OTHER_KIND,
  OWNED,
  OWNER,
  OWNER_KIND,
  SEATLESS,
  SEATLESS_KIND,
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
} from '../utils/time-offer-world';

const NOT_OPEN = 'That time is no longer open in your calendar. Pick another one.';
const COUNT = 'Pick one to three different times.';
const flags = ['FEATURE_COACH_BROADCASTS', 'FEATURE_MESSAGING_CORE_V2'];
const saved = flags.map((f) => process.env[f]);

beforeEach(() => {
  onMonday();
  process.env.FEATURE_MESSAGING_CORE_V2 = 'true';
});
afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
  flags.forEach((f, i) => {
    if (saved[i] === undefined) delete process.env[f];
    else process.env[f] = saved[i];
  });
});

const lines = (message: Row) => String(message.body).split('\n');

describe('sending an offer', () => {
  it('three times: one message with its line, its card and the usual ping, push and audit row', async () => {
    const w = offerWorld();
    // Out of order on purpose: the card and the line are in order.
    const sent = await w.send([THU_18Z, TUE_10, FRI_16Z]);
    expect(sent).toMatchObject({ coach_id: HEAD, client_id: ANA, sender_id: HEAD });
    expect(lines(sent)).toEqual([
      'Open times for Video check-in, 30 minutes:',
      'Tue, Oct 6, 10:00 AM PDT',
      'Thu, Oct 8, 11:00 AM PDT',
      'Fri, Oct 9, 9:00 AM PDT',
      'Book one of them in Calendar.',
    ]);
    const same = {
      coach_id: HEAD,
      session_type_id: ASK,
      title: 'Video check-in',
      duration_minutes: 30,
      coach_timezone: 'America/Los_Angeles',
    };
    expect(sent.card).toEqual({
      card_type: 'time_offer',
      ref_id: ASK,
      snapshot: {
        ...same,
        cancel_notice_hours: 24,
        times: [TUE_10, THU_18Z, FRI_16Z].map((t) => ({
          start_at: t,
          end_at: plus(t, 30),
          state: 'open',
        })),
        booked: null,
      },
    });
    expect(w.db.cards.map((c) => c.snapshot)).toEqual([
      { ...same, times: [TUE_10, THU_18Z, FRI_16Z], booked: null },
    ]);
    expect((await w.read(sent)).card).toEqual(sent.card);
    expect(w.pings).toEqual([`new-message ${HEAD} ${ANA}`]);
    await new Promise((r) => setImmediate(r));
    expect(w.pushes).toHaveBeenCalledTimes(1);
    expect(w.audits).toHaveLength(1);
    expect(w.audits[0]).toMatchObject({
      action: 'messaging.sent',
      targetId: sent.id,
      metadata: { message_kind: 'time_offer' },
    });
    // The coach's own call link is nowhere in the line, the card or the audit row.
    expect(JSON.stringify([sent, w.db.cards, w.audits])).not.toContain(CALL_LINK);
  });

  it('one time: the line speaks of one', async () => {
    const w = offerWorld();
    expect(lines(await w.send([TUE_10]))).toEqual([
      'An open time for Video check-in, 30 minutes:',
      'Tue, Oct 6, 10:00 AM PDT',
      'Book it in Calendar.',
    ]);
  });

  it.each([
    ['America/Los_Angeles', 'Thu, Oct 8, 11:00 AM PDT'],
    ['Asia/Tokyo', 'Fri, Oct 9, 3:00 AM GMT+9'],
    ['Africa/Abidjan', 'Thu, Oct 8, 6:00 PM GMT'],
    ['UTC', 'Thu, Oct 8, 11:00 AM PDT'], // "UTC" is no zone a person chose: the coach's then
    [null, 'Thu, Oct 8, 11:00 AM PDT'],
  ])('the line is in the zone of the client (%s)', async (zone, line) => {
    const w = offerWorld();
    if (zone) w.db.suppliedZones.set(ANA, zone);
    expect(lines(await w.send([THU_18Z]))[1]).toBe(line);
  });

  it('no zone known for the client at all: the zone of the calendar that offers', async () => {
    const w = offerWorld();
    w.db.coachZones.set(HEAD, null);
    const row = w.db.users.find((u) => u.id === SECOND);
    Object.assign(row ?? {}, { coach_profile: { timezone: 'America/New_York' } });
    const sent = await w.send([THU_18Z], { session_type_id: SECOND_KIND }, SECOND);
    expect(lines(sent)[1]).toBe('Thu, Oct 8, 2:00 PM EDT');
    expect(viewOf(sent).coach_timezone).toBe('America/New_York');
  });

  it('the week the clock changes: each line names its own side, and the end is 30 real minutes on', async () => {
    const w = offerWorld();
    const night = { coach_id: HEAD, date: '2026-11-01', kind: 'extra' as const };
    w.db.addOverride({ ...night, start_minute: 0, end_minute: 240 });
    const starts = [
      '2026-10-30T16:00:00.000Z',
      '2026-11-01T08:45:00.000Z',
      '2026-11-02T17:00:00.000Z',
    ];
    const sent = await w.send(starts);
    expect(lines(sent).slice(1, 4)).toEqual([
      'Fri, Oct 30, 9:00 AM PDT',
      'Sun, Nov 1, 1:45 AM PDT',
      'Mon, Nov 2, 9:00 AM PST',
    ]);
    // 1:45 PDT to 1:15 PST.
    expect(viewOf(sent).times).toContainEqual({
      start_at: starts[1],
      end_at: '2026-11-01T09:15:00.000Z',
      state: 'open',
    });
    await w.book(sent, starts[1]);
    expect(viewOf(await w.read(sent)).booked).toMatchObject({ end_at: '2026-11-01T09:15:00.000Z' });
  });

  it('a second coach on the team offers from the own calendar, in the chat of the head coach', async () => {
    const w = offerWorld();
    // The head coach is busy at that time; it is not the head coach's calendar.
    const busy = { start_at: new Date(TUE_10), end_at: new Date(plus(TUE_10, 30)) };
    w.db.addSession({ id: id(90), coach_id: HEAD, status: 'scheduled', ...busy });
    const sent = await w.send([TUE_10], { session_type_id: SECOND_KIND }, SECOND);
    expect(sent).toMatchObject({ coach_id: HEAD, sender_id: SECOND });
    expect(viewOf(sent)).toMatchObject({ coach_id: SECOND, title: 'Form check' });
    expect(statesOf(await w.read(sent))).toEqual(['open']);
    expect(w.pings).toEqual([`new-message ${HEAD} ${ANA}`]);
  });
});

describe('who may offer', () => {
  const NOT_FOUND = [404, 'Not Found', 'Client not found'];
  const NOT_BOOKABLE = [
    403,
    'COACH_NOT_BOOKABLE',
    'This client cannot book sessions with you, so these times were not sent.',
  ];
  it.each<[string, string, string, string, unknown[]]>([
    ['another coach', OTHER, ANA, OTHER_KIND, NOT_FOUND],
    ['a second coach without this client', SECOND, CAM, SECOND_KIND, NOT_FOUND],
    ['a client', BEN, ANA, ASK, NOT_FOUND],
    ['the older of two open delegations', EARLIER, ANA, EARLIER_KIND, NOT_BOOKABLE],
    ['a delegation without a live seat', SEATLESS, BEN, SEATLESS_KIND, NOT_BOOKABLE],
    ['an owner who coaches nobody', OWNER, ANA, OWNER_KIND, NOT_FOUND],
    ['an owner whose own client it is', OWNER, OWNED, OWNER_KIND, NOT_BOOKABLE],
  ])('%s is refused and nothing is sent', async (_who, who, to, kind, answer) => {
    const w = offerWorld();
    const r = await refusal(w.send([TUE_10], { session_type_id: kind }, who, to));
    expect([r.status, r.code, r.message]).toEqual(answer);
    expect([w.db.messages, w.pings]).toEqual([[], []]);
  });

  it('those two delegations may write, so the refusal is about booking', async () => {
    const w = offerWorld();
    await w.coach.send(w.req(EARLIER), ANA, { body: 'Hi' });
    await w.coach.send(w.req(SEATLESS), BEN, { body: 'Hi' });
    expect(w.db.messages).toHaveLength(2);
  });

  it('a former coach is refused', async () => {
    const w = offerWorld();
    await w.send([TUE_10]);
    const ana = w.db.users.find((u) => u.id === ANA);
    Object.assign(ana ?? {}, { coach_id: OTHER });
    expect(await refusal(w.send([THU_18Z]))).toMatchObject({ status: 404 });
    expect(w.db.messages).toHaveLength(1);
  });

  it('a blocked pair: 403 BLOCKED, as in a normal send', async () => {
    const w = offerWorld();
    w.blocked.pair = true;
    expect(await refusal(w.send([TUE_10]))).toMatchObject({ status: 403, code: 'BLOCKED' });
    expect(w.db.messages).toEqual([]);
  });

  it('a block comes before the key: an offer sent before it is not answered again', async () => {
    const w = offerWorld();
    const { client_message_id } = await w.send([TUE_10]);
    w.blocked.pair = true;
    const again = w.send([TUE_10], { client_message_id });
    expect(await refusal(again)).toMatchObject({ status: 403, code: 'BLOCKED' });
  });

  it('stands beside the normal send: same guards of the class, 30 a minute', () => {
    const of = (name: string) => {
      const route = Reflect.get(CoachMessagingController.prototype, name);
      return Reflect.getMetadataKeys(route)
        .filter((k: unknown) => String(k).startsWith('THROTTLER:'))
        .map((k: unknown) => [k, Reflect.getMetadata(k, route)]);
    };
    expect(of('sendTimeOffer').length).toBeGreaterThan(0);
    expect(of('sendTimeOffer')).toEqual(of('send'));
    expect(Reflect.getMetadata('imports', MessagingModule)).toContain(SchedulingModule);
    expect(Reflect.getMetadata('imports', SchedulingModule)).not.toContain(MessagingModule);
  });
});

describe('what may be offered', () => {
  const MIN = 60_000;
  const taken = (w: OfferWorld) =>
    w.db.addSession({
      id: id(90),
      coach_id: HEAD,
      status: 'requested',
      start_at: new Date(TUE_10),
      end_at: new Date(plus(TUE_10, 30)),
    });
  const options = (w: OfferWorld, set: Row) => {
    const coach = w.db.users.find((u) => u.id === HEAD);
    Object.assign(coach?.coach_profile ?? {}, set);
  };
  const gone = NOW.getTime() - 30 * MIN;
  it.each<[string, string, string[], (w: OfferWorld) => void, unknown[], string | null]>([
    [
      'a kind of another coach',
      OTHER_KIND,
      [TUE_10],
      () => {},
      [400, 'SESSION_TYPE_UNAVAILABLE'],
      null,
    ],
    ['a closed kind', CLOSED, [TUE_10], () => {}, [400, 'SESSION_TYPE_UNAVAILABLE'], null],
    ['no start', ASK, [], () => {}, [400, 'INVALID_TIME', COUNT], null],
    [
      'four starts',
      ASK,
      [TUE_10, THU_18Z, FRI_16Z, plus(FRI_16Z, 60)],
      () => {},
      [400, 'INVALID_TIME', COUNT],
      null,
    ],
    [
      'the same start twice, written in two ways',
      ASK,
      [TUE_10, '2026-10-06T10:00:00-07:00'],
      () => {},
      [400, 'INVALID_TIME', COUNT],
      null,
    ],
    [
      'a start with seconds',
      ASK,
      ['2026-10-06T17:00:30.000Z'],
      () => {},
      [400, 'INVALID_TIME', COUNT],
      null,
    ],
    [
      'a start outside the hours',
      ASK,
      [TUE_10, plus(TUE_10, -120)],
      () => {},
      [409, 'SLOT_UNAVAILABLE', NOT_OPEN],
      plus(TUE_10, -120),
    ],
    ['a taken start', ASK, [TUE_10, THU_18Z], taken, [409, 'SLOT_TAKEN', NOT_OPEN], TUE_10],
    [
      'a past start',
      ASK,
      [new Date(gone).toISOString()],
      () => {},
      [400, 'SESSION_IN_PAST', NOT_OPEN],
      new Date(gone).toISOString(),
    ],
    [
      'a start inside the shortest notice',
      ASK,
      [TUE_10],
      (w) => options(w, { booking_min_notice_minutes: 27 * 60 }),
      [400, 'SESSION_IN_PAST', NOT_OPEN],
      TUE_10,
    ],
    [
      'a start too far ahead',
      ASK,
      [TUE_10, FRI_16Z],
      (w) => options(w, { booking_window_days: 3 }),
      [400, 'BEYOND_BOOKING_HORIZON', NOT_OPEN],
      FRI_16Z,
    ],
  ])('%s: refused, nothing is sent', async (_what, kind, starts, change, answer, start_at) => {
    const w = offerWorld();
    change(w);
    const r = await refusal(w.send(starts, { session_type_id: kind }));
    expect([r.status, r.code, r.message].slice(0, answer.length)).toEqual(answer);
    expect(r.details).toEqual(start_at ? { start_at } : {});
    expect([w.db.messages, w.db.cards, w.pings, w.audits]).toEqual([[], [], [], []]);
  });

  it('a welcome kind: once, and refused while the client has such a call coming', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10], { session_type_id: WELCOME });
    await w.book(sent, TUE_10);
    const r = await refusal(w.send([THU_18Z], { session_type_id: WELCOME }));
    expect([r.status, r.code]).toEqual([409, 'WELCOME_ALREADY_BOOKED']);
    expect(r.message).toBe(
      'This client already has a welcome call booked. Pick another appointment type.',
    );
    expect(w.db.messages).toHaveLength(1);
  });

  it.each(['body', 'card', 'title', 'duration_minutes', 'coach_id'])(
    'a request with "%s" is refused: the server makes the message',
    async (field) => {
      const w = offerWorld();
      expect(await refusal(w.send([TUE_10], { [field]: 'x' }))).toMatchObject({ status: 400 });
      expect(await refusal(w.send(['Tuesday at ten']))).toMatchObject({ status: 400 });
      expect(w.db.messages).toEqual([]);
    },
  );
});

describe('the key comes first', () => {
  const again = async (w: OfferWorld, first: Row, starts = [TUE_10, THU_18Z]) => {
    const { pings, audits, db } = w;
    const before = [pings.length, audits.length, db.messages.length, db.cards.length];
    const second = await w.send(starts, { client_message_id: first.client_message_id });
    expect([pings.length, audits.length, db.messages.length, db.cards.length]).toEqual(before);
    expect(second.id).toBe(first.id);
    return second;
  };

  it('the same key answers the first message with its card, and sends nothing', async () => {
    const w = offerWorld();
    const first = await w.send([TUE_10, THU_18Z]);
    expect(await again(w, first)).toEqual(first);
    // As a header too, and in capitals of another request for other times.
    const header = await w.offer(
      HEAD,
      ANA,
      { session_type_id: ASK, starts: [FRI_16Z] },
      String(first.client_message_id),
    );
    expect(header).toEqual(first);
  });

  it('also after the client booked one of the times', async () => {
    const w = offerWorld();
    const first = await w.send([TUE_10, THU_18Z]);
    const session = await w.book(first, TUE_10);
    const second = await again(w, first);
    expect(viewOf(second).booked).toMatchObject({ session_id: session.id, status: 'scheduled' });
  });

  it('also after a time was closed, and after the kind was', async () => {
    const w = offerWorld();
    const first = await w.send([TUE_10, THU_18Z]);
    const off = { coach_id: HEAD, date: '2026-10-06', kind: 'holiday' as const };
    w.db.addOverride({ ...off, start_minute: null, end_minute: null });
    expect(statesOf(await again(w, first))).toEqual(['gone', 'open']);
    await w.db.sessionType.update({ where: { id: ASK }, data: { archived_at: new Date() } });
    expect(statesOf(await again(w, first))).toEqual(['gone', 'gone']);
  });

  it('two requests with one key in the same moment: one message, one ping', async () => {
    const w = offerWorld();
    const client_message_id = w.newKey();
    const both = await Promise.all([
      w.send([TUE_10], { client_message_id }),
      w.send([TUE_10], { client_message_id }),
    ]);
    expect(both[1]).toEqual(both[0]);
    expect([w.db.messages.length, w.db.cards.length, w.pings.length]).toEqual([1, 1, 1]);
  });

  it('a key of a normal message, or of another chat, is refused', async () => {
    const w = offerWorld();
    const client_message_id = w.newKey();
    await w.coach.send(w.req(HEAD), ANA, { body: 'Hi', client_message_id });
    const other = await w.send([TUE_10], {}, HEAD, BEN);
    for (const key of [client_message_id, other.client_message_id]) {
      const r = await refusal(w.send([TUE_10], { client_message_id: key }));
      expect([r.status, r.code]).toEqual([409, 'messaging.idempotency_key_reused']);
    }
    expect(w.db.messages).toHaveLength(2);
  });

  it('no key at all is refused: a lost answer could not be asked for again', async () => {
    const w = offerWorld();
    const r = await refusal(w.offer(HEAD, ANA, { session_type_id: ASK, starts: [TUE_10] }));
    expect([r.status, r.code]).toEqual([400, 'messaging.idempotency_key_invalid']);
  });
});

describe('in the chat', () => {
  it.each([
    ['on', 'on'],
    ['on', 'off'],
    ['off', 'on'],
    ['off', 'off'],
  ])('broadcasts %s, message actions %s: both sides read the view', async (cards, v2) => {
    process.env.FEATURE_COACH_BROADCASTS = cards === 'on' ? 'true' : 'false';
    process.env.FEATURE_MESSAGING_CORE_V2 = v2 === 'on' ? 'true' : 'false';
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    expect((await w.read(sent)).card).toEqual(sent.card);
    expect(Object.keys(viewOf(sent))).toContain('cancel_notice_hours');
  });

  it('a damaged card reads as no card, the line stays, and the log names the message only', async () => {
    const warn = jest.spyOn(Logger.prototype, 'warn').mockImplementation();
    const good = viewOf(await offerWorld().send([TUE_10]));
    const stored = { ...good, times: [TUE_10], cancel_notice_hours: undefined };
    const { cancel_notice_hours: _none, ...form } = stored;
    const damaged: Row[] = [
      { ...form, note: 'more than the form' },
      { ...form, times: [] },
      { ...form, times: [TUE_10, TUE_10] },
      { ...form, times: [THU_18Z, TUE_10] },
      { ...form, times: ['soon'] },
      { ...form, times: [TUE_10, THU_18Z, FRI_16Z, plus(FRI_16Z, 60)] },
      { ...form, duration_minutes: '30' },
      { ...form, title: '' },
      { ...form, coach_id: null },
      { ...form, booked: { session_id: id(90), start_at: THU_18Z } },
      { ...form, booked: 'yes' },
    ];
    for (const snapshot of damaged) {
      const w = offerWorld();
      const sent = await w.send([TUE_10]);
      w.db.cards = w.db.cards.map((c) => (c.message_id === sent.id ? { ...c, snapshot } : c));
      warn.mockClear();
      const read = await w.read(sent);
      expect([read.card, read.body]).toEqual([null, sent.body]);
      const logged = warn.mock.calls.map(([line]) => String(line));
      expect(logged).toHaveLength(2);
      expect(logged[0]).toContain(String(sent.id));
      expect(logged.join()).not.toMatch(/Video|2026|Ana|Kim/);
    }
  });

  it('pins, pin, a quoted reply, the list of chats: the line, and no card', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    const thread = await w.messaging.resolveThreadForClient(ANA);
    const pinned: Row = await w.actions.pin(thread, String(sent.id));
    const [listed]: Row[] = (await w.client.listPins(w.req(ANA))).items;
    const unpinned: Row = await w.actions.unpin(thread, String(sent.id));
    for (const row of [pinned, listed, unpinned]) {
      expect(row.body).toBe(sent.body);
      expect(row).not.toHaveProperty('card');
    }
    const quote = { body: 'Tuesday works', reply_to_id: String(sent.id) };
    const reply: Row = { ...(await w.client.send(w.req(ANA), quote)) };
    expect((await w.read(reply)).reply_to).toMatchObject({
      kind: 'text',
      preview: String(sent.body).replace(/\n/g, ' '),
    });
    Object.assign(w.prisma, { $queryRaw: async () => [{ ...sent, card_type: 'time_offer' }] });
    const { items } = await w.inbox.inboxForCoach(HEAD, {});
    expect(items[0].last_message).toMatchObject({ kind: 'text' });
    expect(items[0].last_message?.preview).toMatch(
      /^An open time for Video check-in, 30 minutes: /,
    );
    expect(items[0].last_message).not.toHaveProperty('card_type');
  });

  it('the text of an offer cannot be edited; a normal message can', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    const thread = await w.messaging.resolveThreadForCoach(HEAD, ANA);
    const r = await refusal(w.actions.edit(thread, String(sent.id), 'Other times'));
    expect([r.status, r.code, r.message]).toEqual([
      400,
      'messaging.not_editable',
      'An offer of times cannot be edited. Delete it and send new times.',
    ]);
    expect((await w.read(sent)).body).toBe(sent.body);
    const plain = await w.coach.send(w.req(HEAD), ANA, { body: 'Hi' });
    const edited = await w.actions.edit(thread, String(plain.id), 'Hello');
    expect(edited.body).toBe('Hello');
    expect(edited).not.toHaveProperty('card');
  });

  it('delete takes the offer back for both, and its answer has no card', async () => {
    const w = offerWorld();
    const sent = await w.send([TUE_10]);
    const thread = await w.messaging.resolveThreadForCoach(HEAD, ANA);
    expect(await w.actions.delete(thread, String(sent.id))).not.toHaveProperty('card');
    expect(await w.read(sent)).toMatchObject({ card: null, body: null, deleted: true });
    expect(w.db.cards).toEqual([]);
  });
});

describe('the reads of a page', () => {
  const page = async (w: OfferWorld): Promise<Record<string, number>> => {
    w.db.reads = [];
    await w.client.listThread(w.req(ANA), { limit: 30 });
    const by: Record<string, number> = {};
    for (const r of w.db.reads) by[r] = (by[r] ?? 0) + 1;
    return by;
  };
  const chat = async (w: OfferWorld, n: number) => {
    for (let i = 0; i < n; i++) await w.coach.send(w.req(HEAD), ANA, { body: `Message ${i}` });
  };
  const sum = (by: Record<string, number>) => Object.values(by).reduce((a, b) => a + b, 0);
  const CALENDAR = {
    'coachAvailability.findMany': 1,
    'coachAvailabilityOverride.findMany': 1,
    'coachingSession.findMany': 1,
    'sessionType.findUnique': 1,
  };

  it('30 messages with three offers: five more than without, six when one is booked', async () => {
    const w = offerWorld();
    await chat(w, 30);
    const without = await page(w);
    expect(without['coachAvailability.findMany']).toBeUndefined();
    const offers = [await w.send([TUE_10]), await w.send([THU_18Z]), await w.send([FRI_16Z])];
    const open = await page(w);
    expect(open).toEqual({
      ...without,
      ...CALENDAR,
      'user.findUnique': (without['user.findUnique'] ?? 0) + 1,
    });
    expect(sum(open) - sum(without)).toBe(5);
    await w.book(offers[1], THU_18Z);
    const booked = await page(w);
    expect(booked).toEqual({ ...open, 'coachingSession.findMany': 2 });
  });

  it('two more for the offers of a second coach, one more for a welcome kind', async () => {
    const w = offerWorld();
    const without = sum(await page(w));
    await w.send([TUE_10], { session_type_id: SECOND_KIND }, SECOND);
    await w.send([THU_18Z], { session_type_id: SECOND_KIND }, SECOND);
    const second = await page(w);
    expect(sum(second) - without).toBe(7);
    expect(second['subCoachAssignment.findFirst']).toBe(1);
    const v = offerWorld();
    await v.send([TUE_10], { session_type_id: WELCOME });
    expect(sum(await page(v)) - without).toBe(6);
  });

  it('nothing for offers that are past, one read for booked ones', async () => {
    const w = offerWorld();
    const without = sum(await page(w));
    const sent = await w.send([TUE_10]);
    const used = await w.send([THU_18Z, FRI_16Z]);
    await w.book(used, THU_18Z);
    jest.setSystemTime(new Date(plus(TUE_10, 0)));
    expect(sum(await page(w)) - without).toBe(1);
    expect(viewOf(await w.read(sent)).cancel_notice_hours).toBeNull();
    expect(statesOf(await w.read(sent))).toEqual(['past']);
    expect(cardOf(await w.read(used)).ref_id).toBe(ASK);
  });
});
