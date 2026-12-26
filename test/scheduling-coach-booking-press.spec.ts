/**
 * SESSIONS-REPEAT-BE (#203-E205, #203-E207, d114): a coach books a session with
 * a client, once or every week. The press: what is written, what is refused,
 * the second press, and what the client is told, over HTTP on the in-memory
 * Prisma double (test/utils/coach-booking-world.ts). The number in a name is
 * the point of the order it holds. What only a database can show is in
 * test/rls/coach-booking-rls.spec.ts.
 */
import { SchedulingOpenSlotsService } from '../src/scheduling/scheduling-open-slots.service';
import { NOW, PRESS, iso, nine, plus, samAndClients } from './utils/coach-booking-world';
import type { Press } from './utils/coach-booking-world';

type Row = Record<string, unknown>;
const ROOM = 'https://meet.example.com/sam';
const YEAR = 365 * 24 * 60;
/** The id of another press. */
const OTHER = '5b0e3c1a-9f41-4b7e-8a2d-6c1f0d9e7a35';

let world: Awaited<ReturnType<typeof samAndClients>>;
beforeEach(async () => {
  world = await samAndClients();
});
afterEach(() => world.close());

const weeks = (count: number) => Array.from({ length: count }, (_, week) => iso(nine(week * 7)));
const refusal = ({ status, body }: Press) => [status, body.code, body.message];
const NOT_FOR_THIS_COACH = [
  403,
  'COACH_NOT_BOOKABLE',
  'This client cannot book sessions with you.',
];
const NOT_READ = [400, 'INVALID_TIME', 'Those dates could not be read. Pick the first time again.'];
const ONE_TAKEN = 'One of these times was just taken. Look at the dates again.';

/** Whose time is held, by start. */
const held = () => world.db.sessions.map((s) => [s.client_id, s.status, iso(s.start_at as Date)]);
const told = () => world.inbox.map((n) => [n.user_id, n.payload?.title, n.body]);
/** What stands, what was told and what was written down. */
const state = () => JSON.stringify([world.db.sessions, world.inbox, world.pushes, world.audits]);

/** The press waits two minutes for the calendar of Sam. */
const waits = (more: Row) => {
  const later = plus(new Date(), 2);
  return world.db.whileCalendarIsHeld(
    'sam',
    () => world.book(more),
    () => jest.setSystemTime(later),
  );
};

/** The next read of what holds the calendar is followed at once by `then`, before anything else. */
function rightAfterTheRead(then: () => void) {
  const table = world.db.coachingSession;
  const read = table.findMany;
  let done = false;
  table.findMany = async (args) => {
    const rows = await read(args);
    const status = args.where?.status as { in?: string[] } | undefined;
    if (!done && status?.in) {
      done = true;
      then();
    }
    return rows;
  };
}

describe('acceptance checks', () => {
  it('1. 7. 11. acceptance check 2: the twelve of the look stand, and Jordan is told once', async () => {
    world.dayOff('2027-01-18');
    world.add('of-ana', nine(42));
    const forget = jest.spyOn(SchedulingOpenSlotsService.prototype, 'invalidateCoach');
    const { dates } = (await world.look({ count: '12' })).body;
    const starts = dates.flatMap((d) => (d.skipped ? [] : [d.start_at]));
    const { status, body } = await world.book({ starts });
    expect([status, body.count, body.last_start_at]).toEqual([201, 12, '2027-04-05T16:00:00.000Z']);
    expect(body.session).toMatchObject({
      id: PRESS,
      client_id: 'jordan',
      status: 'scheduled',
      title: 'Strength',
      start_at: starts[0],
      end_at: iso(plus(nine(0), 60)),
      repeats: true,
      coach_name: 'Sam',
      client_name: 'Jordan',
    });
    expect(JSON.stringify(body)).not.toContain('series_id');

    const rows = world.db.sessions.filter((s) => s.client_id === 'jordan');
    expect(rows.map((s) => iso(s.start_at as Date))).toEqual(starts);
    for (const row of rows) {
      expect(row).toMatchObject({
        coach_id: 'sam',
        session_type_id: 'strength',
        status: 'scheduled',
        title: 'Strength',
        end_at: plus(row.start_at as Date, 60),
        approved_at: NOW,
        request_expires_at: null,
        series_id: PRESS,
      });
    }
    expect(new Set(rows.map((s) => s.id)).size).toBe(12);
    expect(rows[0].id).toBe(PRESS);

    expect(told()).toEqual([
      [
        'jordan',
        'Sessions booked',
        'Sam booked 12 sessions with you, on Mondays. The first is Mon, Jan 4, 9:00 AM PST.',
      ],
    ]);
    expect(world.pushes.map((p) => [p.userId, p.kind, p.title, p.data.sessionId])).toEqual([
      ['jordan', 'booking_confirmed', 'Sessions booked', PRESS],
    ]);
    const booked = world.audits.filter((a) => a.action === 'session.booked_by_coach');
    expect(booked).toEqual([
      expect.objectContaining({
        actorId: 'sam',
        tenantCoachId: 'sam',
        targetUserId: 'jordan',
        targetId: PRESS,
        metadata: { count: 12, first_start_at: starts[0], last_start_at: starts[11] },
      }),
    ]);
    expect(forget.mock.calls).toEqual([['sam']]);
  });

  it('9. acceptance check 3: the answer was lost and the same press comes again: still 12, still one notice', async () => {
    const first = await world.book({ starts: weeks(12) });
    const again = await world.book({ starts: weeks(12) });
    expect(again.status).toBe(201);
    expect([again.body.count, again.body.last_start_at]).toEqual([12, first.body.last_start_at]);
    expect(again.body.session.id).toBe(PRESS);
    expect([world.db.sessions.length, world.inbox.length, world.pushes.length]).toEqual([12, 1, 1]);
    expect(world.audits.filter((a) => a.action === 'session.booked_by_coach')).toHaveLength(1);
  });

  it('8. acceptance check 4: Ana took one of the Mondays: nothing is booked, and the answer names it', async () => {
    world.add('of-ana', nine(14));
    const before = state();
    const write = jest.spyOn(world.db.coachingSession, 'createMany');
    const taken = await world.book({ starts: weeks(12) });
    expect(refusal(taken)).toEqual([409, 'SLOT_TAKEN', ONE_TAKEN]);
    expect(taken.body.starts).toEqual([iso(nine(14))]);
    world.add('of-ana-2', plus(nine(21), 30));
    const more = await world.book({ starts: weeks(12) });
    expect(refusal(more)).toEqual([
      409,
      'SLOT_TAKEN',
      '2 of these times were just taken. Look at the dates again.',
    ]);
    expect(more.body.starts).toEqual([iso(nine(14)), iso(nine(21))]);
    world.db.sessions.pop();
    expect(state()).toBe(before);
    expect(write).not.toHaveBeenCalled();
  });

  it('1. 7. acceptance check 5: one session today, half an hour from now, on a day off, outside the hours', async () => {
    world.db.availability = [];
    world.dayOff('2027-01-01');
    const { status, body } = await world.book({ starts: [iso(plus(NOW, 30))] });
    expect([status, body.count, body.last_start_at]).toEqual([201, 1, iso(plus(NOW, 30))]);
    expect(body.session).toMatchObject({ id: PRESS, status: 'scheduled', repeats: false });
    expect(world.db.sessions.map((s) => [s.id, s.series_id])).toEqual([[PRESS, null]]);
    expect(told()).toEqual([
      [
        'jordan',
        'Session booked',
        'Sam booked your Strength session for Fri, Jan 1, 10:30 AM PST.',
      ],
    ]);
  });

  it('10. acceptance check 6: a client of another coach: refused, nothing is written', async () => {
    const before = state();
    expect(refusal(await world.book({ client_id: 'bo' }))).toEqual(NOT_FOR_THIS_COACH);
    expect(state()).toBe(before);
  });
});

describe('7. exactly these starts', () => {
  const list = (...starts: unknown[]) => ({ starts });
  it.each<[string, Row]>([
    ['none', list()],
    ['53', { starts: weeks(53) }],
    ['the wrong order', list(iso(nine(7)), iso(nine(0)))],
    ['the same one twice', list(iso(nine(0)), iso(nine(0)))],
    ['seconds', list('2027-01-04T17:00:30.000Z')],
    ['no offset', list('2027-01-04T17:00:00')],
    ['words', list('Monday')],
    ['a number', list(1_799_082_000_000)],
    ['nothing in the list', list(iso(nine(0)), null)],
    ['8 days apart', list(iso(nine(0)), iso(nine(8)))],
    ['an hour off', list(iso(nine(0)), iso(plus(nine(7), 60)))],
    ['a minute off', list(iso(nine(0)), iso(plus(nine(7), 1)))],
    ['168 hours over the clock change', list(iso(nine(63)), iso(plus(nine(70), 60)))],
  ])('7. %s: refused, nothing is written', async (_name, more) => {
    const before = state();
    expect(refusal(await world.book(more))).toEqual(NOT_READ);
    expect(state()).toBe(before);
  });

  it.each<[string, Row]>([
    ['starts that are no list', { starts: iso(nine(0)) }],
    ['an id that is no UUID', { id: 'first' }],
    ['no client', { client_id: undefined }],
    ['no kind', { session_type_id: undefined }],
    ['a field nobody knows', { note: 'for later' }],
  ])('7. %s: 400', async (_name, more) => {
    const before = state();
    expect((await world.book(more)).status).toBe(400);
    expect(state()).toBe(before);
  });

  it('7. weeks may be left out, any offset is read, and the length is the one of the kind', async () => {
    const starts = ['2027-03-01T18:00:00+01:00', iso(nine(63)), iso(nine(84))];
    const { status, body } = await world.book({ starts, session_type_id: 'mobility' });
    expect([status, body.count, body.last_start_at]).toEqual([201, 3, iso(nine(84))]);
    expect(world.db.sessions.map((s) => [s.start_at, s.end_at])).toEqual(
      [56, 63, 84].map((days) => [nine(days), plus(nine(days), 30)]),
    );
  });

  it('7. what the look lists for 2:30 AM on March 14 can be booked', async () => {
    const start_at = '2027-03-07T10:30:00.000Z';
    const { dates } = (await world.look({ start_at, count: '2' })).body;
    const starts = dates.map((d) => d.start_at);
    expect(starts[1]).toBe('2027-03-14T10:30:00.000Z');
    expect((await world.book({ starts })).body.count).toBe(2);
  });

  it('7. also when March 14 is the first of them, an hour later than the others', async () => {
    const start_at = '2027-03-07T10:30:00.000Z';
    world.add('of-ana', new Date(start_at));
    const { dates } = (await world.look({ start_at, count: '3' })).body;
    const starts = dates.flatMap((d) => (d.skipped ? [] : [d.start_at]));
    expect(starts).toEqual([
      '2027-03-14T10:30:00.000Z',
      '2027-03-21T09:30:00.000Z',
      '2027-03-28T09:30:00.000Z',
    ]);
    expect((await world.book({ starts })).body.count).toBe(3);
  });
});

describe('8. all or nothing', () => {
  it('8. a request past its answer time gives its time back, one that waits keeps it', async () => {
    const request = world.add('asked', nine(7), { status: 'requested' });
    request.request_expires_at = plus(NOW, 60);
    expect((await world.book({ starts: weeks(2) })).body.starts).toEqual([iso(nine(7))]);
    request.request_expires_at = plus(NOW, -1);
    expect((await world.book({ starts: weeks(2) })).status).toBe(201);
    expect(world.db.sessions.map((s) => s.status)).toEqual(['expired', 'scheduled', 'scheduled']);
    expect(world.audits.map((a) => [a.action, a.targetId])).toEqual(
      expect.arrayContaining([
        ['session.expired', 'asked'],
        ['session.booked_by_coach', PRESS],
      ]),
    );
  });

  it('8. what only the floor of the database sees is the same answer, and nothing is told', async () => {
    rightAfterTheRead(() => void world.add('of-ana', nine(14)));
    const taken = await world.book({ starts: weeks(4) });
    expect(refusal(taken)).toEqual([409, 'SLOT_TAKEN', ONE_TAKEN]);
    expect(taken.body.starts).toEqual([iso(nine(14))]);
    expect(held()).toEqual([['ana', 'scheduled', iso(nine(14))]]);
    expect([world.inbox, world.pushes, world.audits]).toEqual([[], [], []]);
  });

  it('7. a request that lapses while the press waits for the calendar gives its time back', async () => {
    const request_expires_at = plus(NOW, 1);
    world.add('asked', nine(7), { status: 'requested', request_expires_at });
    expect((await waits({ starts: weeks(2) })).status).toBe(201);
    expect(world.db.sessions.map((s) => s.status)).toEqual(['expired', 'scheduled', 'scheduled']);
    expect(world.db.sessions[1].approved_at).toEqual(plus(NOW, 2));
  });

  it('7. after the wait: a welcome call that is over is not ahead, and the first and last start count from now', async () => {
    const welcome = { session_type_id: 'welcome' };
    world.add('over', plus(NOW, -59), { ...welcome, client_id: 'jordan' });
    expect((await waits(welcome)).status).toBe(201);
    const row = async (first: Date) =>
      (await waits({ id: OTHER, starts: [first, plus(first, 7 * 24 * 60)].map(iso) })).body;
    expect((await row(plus(NOW, 8))).code).toBe('SESSION_IN_PAST');
    // The last one is 365 days and a minute ahead at the press, and less when the calendar is free.
    expect((await row(plus(NOW, YEAR + 5 - 7 * 24 * 60))).count).toBe(2);
  });

  it('7. a request that lapses after the look at requests still holds its time, and is named', async () => {
    const request_expires_at = plus(NOW, 1);
    world.add('asked', nine(7), { status: 'requested', request_expires_at });
    const kinds = world.db.sessionType;
    const read = kinds.findUnique;
    kinds.findUnique = (args) => {
      jest.setSystemTime(plus(NOW, 2));
      return read(args);
    };
    const taken = await world.book({ starts: weeks(2) });
    expect(refusal(taken)).toEqual([409, 'SLOT_TAKEN', ONE_TAKEN]);
    expect(taken.body.starts).toEqual([iso(nine(7))]);
  });

  it('8. a time that ends when the session starts is free', async () => {
    world.add('before', plus(nine(0), -60));
    world.add('after', plus(nine(0), 60));
    expect((await world.book()).status).toBe(201);
  });
});

describe('9. two presses book once', () => {
  it('9. at the same moment', async () => {
    const both = await Promise.all([
      world.book({ starts: weeks(12) }),
      world.book({ starts: weeks(12) }),
    ]);
    expect(both.map((r) => [r.status, r.body.count])).toEqual([
      [201, 12],
      [201, 12],
    ]);
    expect([world.db.sessions.length, world.inbox.length, world.pushes.length]).toEqual([12, 1, 1]);
  });

  it('9. an hour later, when the session has begun, with another list, and for a welcome call', async () => {
    const welcome = { session_type_id: 'welcome', starts: [iso(plus(NOW, 30))] };
    expect((await world.book(welcome)).status).toBe(201);
    jest.setSystemTime(plus(NOW, 60));
    for (const more of [welcome, { starts: weeks(3) }]) {
      const again = await world.book(more);
      expect([again.status, again.body.count]).toEqual([201, 1]);
      expect(again.body.session).toMatchObject({ id: PRESS, start_at: iso(plus(NOW, 30)) });
    }
    expect([world.db.sessions.length, world.inbox.length]).toEqual([1, 1]);
  });

  it('9. after the row was cancelled from one on: nothing comes back', async () => {
    await world.book({ starts: weeks(4) });
    const third = world.db.sessions[2].id;
    const cut = await world.post(`sessions/${third}/cancel`, { following: true }, 'sam');
    expect(cut.status).toBe(200);
    const before = held();
    expect(before.map((s) => s[1])).toEqual(['scheduled', 'scheduled', 'canceled', 'canceled']);
    expect((await world.book({ starts: weeks(4) })).body.count).toBe(2);
    expect(held()).toEqual(before);
    expect(world.inbox).toHaveLength(2);
  });

  it('8. the count of a second answer is what stands or took place', async () => {
    const again = async () => {
      const { status, body } = await world.book({ starts: weeks(8) });
      return [status, body.count, body.last_start_at];
    };
    await world.book({ starts: weeks(8) });
    const rows = world.db.sessions.map(({ id }) => String(id));
    for (const i of [2, 5, 7]) await world.post(`sessions/${rows[i]}/cancel`, {}, 'sam');
    expect(await again()).toEqual([201, 5, iso(nine(42))]);
    const now = (i: number, status: string) => Object.assign(world.db.sessions[i], { status });
    now(0, 'completed');
    now(1, 'no_show');
    now(3, 'requested');
    now(4, 'pending_provider');
    expect(await again()).toEqual([201, 5, iso(nine(42))]);
    now(4, 'declined');
    now(6, 'expired');
    expect(await again()).toEqual([201, 3, iso(nine(21))]);
    rows.forEach((_, i) => now(i, 'canceled'));
    expect(await again()).toEqual([201, 0, iso(nine(0))]);
  });

  it.each<[string, Row]>([
    ['of another coach', { coach_id: 'lee', client_id: 'bo' }],
    ['of another coach with this client', { coach_id: 'lee', client_id: 'jordan' }],
    ['of another client', { client_id: 'ana' }],
    ['of nobody any more', { client_id: null }],
  ])('9. an id %s: 400 with no word about it', async (_name, more) => {
    world.add(PRESS, nine(3), more);
    const before = state();
    expect(refusal(await world.book())).toEqual(NOT_READ);
    expect(state()).toBe(before);
  });

  it('9. an id that another coach used in the same second: the same 400', async () => {
    rightAfterTheRead(() => void world.add(PRESS, nine(3), { coach_id: 'lee', client_id: 'bo' }));
    expect(refusal(await world.book())).toEqual(NOT_READ);
    expect(held()).toEqual([['bo', 'scheduled', iso(nine(3))]]);
    expect(world.inbox).toEqual([]);
  });

  it('9. a client who went to another coach is not shown again', async () => {
    await world.book();
    Object.assign(world.user('jordan'), { coach_id: 'lee' });
    const again = await world.book();
    expect([again.status, again.body.code]).toEqual([404, 'SESSION_NOT_FOUND']);
    expect(world.db.sessions).toHaveLength(1);
  });
});

describe('10. who and what may be booked', () => {
  it('10. a coach account only', async () => {
    const before = state();
    const words = 'Your calendar belongs to a coach account. Sign in as the coach to see it.';
    for (const who of ['jordan', 'olly']) {
      expect(refusal(await world.book({}, who))).toEqual([403, undefined, words]);
    }
    expect((await world.book({}, null)).status).toBe(401);
    expect(state()).toBe(before);
  });

  it.each<[string, () => void]>([
    ['a client who left', () => Object.assign(world.user('jordan'), { coach_id: null })],
    [
      'a client whom the coach blocked',
      () => world.db.blocks.push({ blocker_id: 'sam', blocked_id: 'jordan' }),
    ],
    [
      'a client who blocked the coach',
      () => world.db.blocks.push({ blocker_id: 'jordan', blocked_id: 'sam' }),
    ],
  ])('10. %s: the same words for every reason, nothing is written', async (_name, change) => {
    change();
    const before = state();
    expect(refusal(await world.book())).toEqual(NOT_FOR_THIS_COACH);
    expect(state()).toBe(before);
  });

  it('10. a kind of another coach, one that is archived and none', async () => {
    const before = state();
    for (const session_type_id of ['of-lee', 'old', 'nothing']) {
      const { status, body } = await world.book({ session_type_id });
      expect([status, body.code]).toEqual([400, 'SESSION_TYPE_UNAVAILABLE']);
    }
    expect(state()).toBe(before);
  });

  it('10. a welcome call: once in a press, one at a time', async () => {
    const welcome = { session_type_id: 'welcome' };
    expect(refusal(await world.book({ ...welcome, starts: weeks(2) }))).toEqual([
      400,
      undefined,
      'A welcome call cannot repeat.',
    ]);
    world.add('ahead', nine(3), { ...welcome, client_id: 'jordan' });
    const { status, body } = await world.book(welcome);
    expect([status, body.code]).toEqual([409, 'WELCOME_ALREADY_BOOKED']);
    expect(world.db.sessions).toHaveLength(1);
  });

  it('10. from 5 minutes to 365 days from now, the first and the last', async () => {
    const at = async (...starts: Date[]) => (await world.book({ starts: starts.map(iso) })).body;
    expect((await at(plus(NOW, 4))).code).toBe('SESSION_IN_PAST');
    expect((await at(plus(NOW, 4), plus(NOW, 4 + 7 * 24 * 60))).code).toBe('SESSION_IN_PAST');
    expect((await at(plus(NOW, YEAR + 1))).code).toBe('BEYOND_BOOKING_HORIZON');
    const last = plus(NOW, YEAR + 1);
    expect((await at(plus(last, -7 * 24 * 60), last)).code).toBe('BEYOND_BOOKING_HORIZON');
    expect(world.db.sessions).toEqual([]);
    expect((await at(plus(NOW, 5))).count).toBe(1);
  });

  it('10. a calendar that is busy speaks to the coach', async () => {
    const busy = Object.assign(new TypeError('timed out'), { code: 'P2028' });
    world.db.coachingSession.createMany = () => Promise.reject(busy);
    expect(refusal(await world.book())).toEqual([
      503,
      'CALENDAR_BUSY',
      'Your calendar is busy right now. Wait a few seconds, then try again.',
    ]);
    expect(world.inbox).toEqual([]);
  });
});

describe('11. what follows a press', () => {
  /** Waits until the work after the answer has come to `count` sessions. */
  const until = async (count: () => number, wanted: number) => {
    for (let i = 0; i < 400 && count() < wanted; i++) await new Promise((r) => setImmediate(r));
    expect(count()).toBe(wanted);
  };

  it("11. the kind's own link stands on every session from the start, and stays", async () => {
    Object.assign(world.db.sessionTypes[0], { default_meeting_url: ROOM });
    const made: unknown[] = [];
    const create = world.db.coachingSession.createMany;
    world.db.coachingSession.createMany = async (args) => {
      made.push(...args.data.map((d) => [d.video_provider, d.video_url]));
      return create(args);
    };
    const { body } = await world.book({ starts: weeks(3) });
    expect(made).toEqual(Array(3).fill(['manual', ROOM]));
    expect(body.session.video_url).toBe(ROOM);
    const done = () => world.db.sessions.filter((s) => s.calendar_event_id).length;
    await until(done, 3);
    expect(world.db.sessions.map((s) => s.video_url)).toEqual(Array(3).fill(ROOM));
  });

  it('11. the answer waits for no calendar and no link', async () => {
    const never = jest
      .spyOn(world.calendar, 'createEvent')
      .mockReturnValue(new Promise(() => undefined));
    expect((await world.book({ starts: weeks(3) })).status).toBe(201);
    expect(world.inbox).toHaveLength(1);
    // One after another: the second waits for the first.
    await until(() => never.mock.calls.length, 1);
  });

  it('11. an error of one session changes nothing and the others go on', async () => {
    const real = world.calendar.createEvent.bind(world.calendar);
    let asked = 0;
    jest.spyOn(world.calendar, 'createEvent').mockImplementation(async (input) => {
      asked += 1;
      if (asked !== 2) return real(input);
      // The second session is gone too, so that nothing about it can be read again.
      world.db.sessions.splice(1, 1);
      throw new TypeError('no calendar');
    });
    expect((await world.book({ starts: weeks(3) })).status).toBe(201);
    await until(() => world.db.sessions.filter((s) => s.calendar_event_id).length, 2);
    expect(held()).toEqual([0, 14].map((days) => ['jordan', 'scheduled', iso(nine(days))]));
    expect(world.inbox.map((n) => n.user_id)).toEqual(['jordan']);
  });
});

describe('11. the words', () => {
  const body = async (more: Row = {}) => {
    world.inbox.length = 0;
    world.db.sessions = [];
    expect((await world.book(more)).status).toBe(201);
    return world.inbox[0]?.body;
  };
  const named = (name: string) => Object.assign(world.db.sessionTypes[0], { name });

  it('11. "session" follows a kind that does not end with it', async () => {
    named('PT session');
    expect(await body()).toBe('Sam booked your PT session for Mon, Jan 4, 9:00 AM PST.');
    named('Intro Session');
    expect(await body()).toBe('Sam booked your Intro Session for Mon, Jan 4, 9:00 AM PST.');
    named('Sessions of strength');
    expect(await body()).toBe(
      'Sam booked your Sessions of strength session for Mon, Jan 4, 9:00 AM PST.',
    );
  });

  it("11. the day is the client's, also when it is another one for the coach", async () => {
    world.db.suppliedZones.set('jordan', 'America/New_York');
    // Monday 11:30 PM in Los Angeles.
    const starts = ['2027-01-05T07:30:00.000Z', '2027-01-12T07:30:00.000Z'];
    expect(await body({ starts })).toBe(
      'Sam booked 2 sessions with you, on Tuesdays. The first is Tue, Jan 5, 2:30 AM EST.',
    );
  });

  it("9. the weekday is the client's own, not the one of UTC, and true for a row with a gap", async () => {
    world.db.suppliedZones.set('jordan', 'America/Los_Angeles');
    // Mondays at 6:00 PM in Los Angeles are Tuesdays in UTC. January 18 is left out.
    const starts = ['2027-01-05', '2027-01-12', '2027-01-26'].map((day) => `${day}T02:00:00.000Z`);
    expect(await body({ starts })).toBe(
      'Sam booked 3 sessions with you, on Mondays. The first is Mon, Jan 4, 6:00 PM PST.',
    );
  });

  it('11. without any zone no date is said', async () => {
    world.db.coachZones.set('sam', 'UTC');
    expect(await body()).toBe(
      'Sam booked your Strength session. Open the session to see the time.',
    );
    expect(await body({ starts: weeks(2) })).toBe(
      'Sam booked 2 sessions with you. Open the session to see the time.',
    );
  });

  it('11. a name of 32 and a kind of 60 stay whole; a longer kind is cut, never the date', async () => {
    Object.assign(world.user('sam'), { name: 'N'.repeat(32) });
    named('k'.repeat(60));
    world.db.suppliedZones.set('jordan', 'Asia/Kolkata');
    const starts = ['2027-09-29T06:30:00.000Z', '2027-10-06T06:30:00.000Z'];
    const [one, row] = [await body({ starts: [starts[0]] }), await body({ starts })];
    expect(one).toBe(
      `${'N'.repeat(32)} booked your ${'k'.repeat(60)} session for Wed, Sep 29, 12:00 PM GMT+5:30.`,
    );
    expect(row).toBe(
      `${'N'.repeat(32)} booked 2 sessions with you, on Wednesdays. The first is Wed, Sep 29, 12:00 PM GMT+5:30.`,
    );
    named(`${'k'.repeat(110)} session`);
    const cut = await body({ starts: [starts[0]] });
    expect(cut).toMatch(/k session for Wed, Sep 29, 12:00 PM GMT\+5:30\.$/);
    world.db.suppliedZones.clear();
    world.db.coachZones.set('sam', 'UTC');
    const [plain, plainRow] = [await body({ starts: [starts[0]] }), await body({ starts })];
    for (const text of [plain, plainRow])
      expect(text).toMatch(/ Open the session to see the time\.$/);
    for (const text of [one, row, cut, plain, plainRow]) {
      expect(text?.length).toBeLessThanOrEqual(160);
    }
  });
});
