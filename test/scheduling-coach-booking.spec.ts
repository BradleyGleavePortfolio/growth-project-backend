/**
 * SESSIONS-REPEAT-BE (#203-E205, #203-E207, d114): a coach books a session with
 * a client, once or every week. The look before the press: who may ask, for
 * whom, what the answer holds and what it costs, over HTTP on the in-memory
 * Prisma double (test/utils/coach-booking-world.ts). The number in a name is
 * the point of the order it holds. The dates themselves are in
 * coach-booking-dates.spec.ts; what only a database can show is in
 * test/rls/coach-booking-rls.spec.ts.
 */
import { fakeOf } from './ai-egress/ai-egress.fakes';
import { NOW, iso, nine, plus, samAndClients } from './utils/coach-booking-world';
import type { Look } from './utils/coach-booking-world';

type Row = Record<string, unknown>;
const YEAR = 365 * 24 * 60;

let world: Awaited<ReturnType<typeof samAndClients>>;
beforeEach(async () => {
  world = await samAndClients();
});
afterEach(() => world.close());

const refusal = ({ status, body }: Look) => [status, body.code, body.message];
const NOT_FOR_THIS_COACH = [
  403,
  'COACH_NOT_BOOKABLE',
  'This client cannot book sessions with you.',
];
const NOT_READ = [400, 'INVALID_TIME', 'Those dates could not be read. Pick the first time again.'];
const NO_KIND = [
  400,
  'SESSION_TYPE_UNAVAILABLE',
  'That appointment type is no longer offered. Pick another type from your coach.',
];

describe('acceptance check 1: twelve Mondays at 9:00 with Jordan', () => {
  it('3. 4. 5. a day off and a time of Ana are left out with the reason; the twelfth is April 5, still at 9:00', async () => {
    world.dayOff('2027-01-18');
    world.add('of-ana', nine(42));
    world.db.suppliedZones.set('jordan', 'America/New_York');
    const { status, body } = await world.look({ count: '12' });
    expect(status).toBe(200);
    const date = (week: number, more: Row = {}) => ({
      start_at: iso(nine(week * 7)),
      end_at: iso(plus(nine(week * 7), 60)),
      state: 'open',
      skipped: false,
      taken_by: null,
      ...more,
    });
    const ana = {
      client_name: 'Ana',
      start_at: '2027-02-15T17:00:00.000Z',
      end_at: '2027-02-15T18:00:00.000Z',
    };
    expect(body).toEqual({
      timezone: 'America/Los_Angeles',
      client_time_zone: 'America/New_York',
      dates: [
        date(0),
        date(1),
        date(2, { state: 'time_off', skipped: true }),
        date(3),
        date(4),
        date(5),
        date(6, { state: 'taken', skipped: true, taken_by: ana }),
        ...[7, 8, 9, 10, 11, 12, 13].map((week) => date(week)),
      ],
    });
    expect(body.dates[13].start_at).toBe('2027-04-05T16:00:00.000Z');
  });
});

describe('3. who may ask, and how', () => {
  it('3. 10. a client, an owner and nobody signed in are refused', async () => {
    const words = 'Your calendar belongs to a coach account. Sign in as the coach to see it.';
    for (const who of ['jordan', 'olly']) {
      const r = await world.look({}, who);
      expect([r.status, r.body.message]).toEqual([403, words]);
    }
    expect((await world.look({}, null)).status).toBe(401);
  });

  it('3. the start is one moment in any offset, and the end is the length of the kind later', async () => {
    const start_at = '2027-01-04T18:00:00+01:00';
    const { body } = await world.look({ start_at, session_type_id: 'mobility' });
    expect(body.dates).toEqual([
      {
        start_at: '2027-01-04T17:00:00.000Z',
        end_at: '2027-01-04T17:30:00.000Z',
        state: 'open',
        skipped: false,
        taken_by: null,
      },
    ]);
  });

  it.each<[string, Record<string, string>]>([
    ['no start', { start_at: '' }],
    ['a start without an offset', { start_at: '2027-01-04T17:00:00' }],
    ['a day alone', { start_at: '2027-01-04' }],
    ['a start in words', { start_at: 'Monday' }],
    ['a start with seconds', { start_at: '2027-01-04T17:00:30.000Z' }],
    ['no count', { count: '' }],
    ['count 0', { count: '0' }],
    ['count 53', { count: '53' }],
    ['count -1', { count: '-1' }],
    ['count 1.5', { count: '1.5' }],
    ['a count in words', { count: 'twelve' }],
  ])('3. %s cannot be read', async (_name, more) => {
    expect(refusal(await world.look(more))).toEqual(NOT_READ);
  });

  it('3. a value that is sent twice is refused, and so is one that is not there', async () => {
    const whole = `client_id=jordan&session_type_id=strength&start_at=${iso(nine(0))}&count=1`;
    const ask = async (query: string) => (await world.ask(query, 'sam')).status;
    expect(await ask(whole)).toBe(200);
    expect(await ask(`${whole}&count=2`)).toBe(400);
    expect(await ask(`${whole}&start_at=${iso(nine(7))}`)).toBe(400);
    expect(await ask(`${whole}&client_id=ana`)).toBe(403);
    expect(await ask(`${whole}&session_type_id=mobility`)).toBe(400);
    expect(await ask('')).toBe(400);
  });
});

describe('4. what holds a time, and whose it is', () => {
  const first = async (more?: Record<string, string>) => (await world.look(more)).body.dates[0];

  it.each<[string, Row, string]>([
    ['confirmed', {}, 'taken'],
    ['on its way', { status: 'pending_provider' }, 'taken'],
    ['a request', { status: 'requested', request_expires_at: plus(NOW, 1) }, 'taken'],
    ['a lapsed request', { status: 'requested', request_expires_at: plus(NOW, -1) }, 'open'],
    ['cancelled', { status: 'canceled' }, 'open'],
    ['declined', { status: 'declined' }, 'open'],
    ['of another coach', { coach_id: 'lee' }, 'open'],
  ])('4. a session of Ana that is %s', async (_name, more, state) => {
    world.add('of-ana', plus(nine(0), 30), more);
    expect((await first()).state).toBe(state);
  });

  it('4. taken_by names the client and the times, and no name once the client went to another coach', async () => {
    const session = world.add('of-ana', plus(nine(0), 30));
    const by = { start_at: iso(plus(nine(0), 30)), end_at: iso(plus(nine(0), 90)) };
    expect((await first()).taken_by).toEqual({ client_name: 'Ana', ...by });
    Object.assign(world.user('ana'), { coach_id: 'lee' });
    expect((await first()).taken_by).toEqual({ client_name: null, ...by });
    session.client_id = null;
    expect((await first()).taken_by).toEqual({ client_name: null, ...by });
  });

  it('4. only the hours of this kind and the hours of every kind count', async () => {
    world.db.availability = [];
    world.db.addWindow('sam', 1, 6 * 60, 22 * 60, 'mobility');
    expect((await first()).state).toBe('outside_hours');
    expect((await first({ session_type_id: 'mobility' })).state).toBe('open');
  });

  it("4. breaks, the daily maximum, the coach's notice and booking window are no state", async () => {
    world.add('before', plus(nine(0), -60));
    Object.assign(world.user('sam').coach_profile ?? {}, {
      booking_buffer_before_min: 30,
      booking_buffer_after_min: 30,
      booking_daily_max: 1,
      booking_min_notice_minutes: 43_200,
      booking_window_days: 1,
    });
    expect((await first()).state).toBe('open');
  });
});

describe('5. one read of the calendar for the whole range', () => {
  it('5. 52 dates cost as many reads as one', async () => {
    for (let week = 0; week < 52; week += 2) world.add(`s${week}`, nine(week * 7));
    let reads = 0;
    const { db } = world;
    for (const table of [
      db.user,
      db.sessionType,
      db.coachAvailability,
      db.coachAvailabilityOverride,
      db.coachingSession,
      db.notificationPreferences,
      db.subCoachAssignment,
      db.teamSubCoachAssignment,
    ]) {
      for (const [name, read] of Object.entries(table)) {
        const counted = (...args: [never]) => {
          reads += 1;
          return read(...args);
        };
        if (name.startsWith('find')) Object.assign(table, { [name]: counted });
      }
    }
    const cost = async (count: string) => {
      reads = 0;
      const { body } = await world.look({ count });
      return { dates: body.dates.length, reads };
    };
    expect(await cost('1')).toEqual({ dates: 2, reads: 11 });
    expect(await cost('52')).toEqual({ dates: 52, reads: 11 });
  });
});

describe("6. the client's zone", () => {
  it('6. is the one the client supplied, and never a stand-in', async () => {
    const zone = async () => (await world.look()).body.client_time_zone;
    expect(await zone()).toBeNull();
    world.db.suppliedZones.set('jordan', 'Asia/Tokyo');
    expect(await zone()).toBe('Asia/Tokyo');
    world.db.suppliedZones.set('jordan', 'UTC');
    expect(await zone()).toBeNull();
    // What the column holds by itself, chosen by nobody.
    jest
      .spyOn(world.db.notificationPreferences, 'findUnique')
      .mockResolvedValue(fakeOf({ timezone: 'America/Los_Angeles', timezone_updated_at: null }));
    expect(await zone()).toBeNull();
  });
});

describe('10. who and what may be booked', () => {
  it.each<[string, () => void]>([
    ['a client of another coach', () => Object.assign(world.user('jordan'), { coach_id: 'lee' })],
    ['a client without a coach', () => Object.assign(world.user('jordan'), { coach_id: null })],
    ['a coach', () => Object.assign(world.user('jordan'), { role: 'coach' })],
    ['nobody', () => Object.assign(world.user('jordan'), { id: 'gone' })],
    [
      'a client whom the coach blocked',
      () => world.db.blocks.push({ blocker_id: 'sam', blocked_id: 'jordan' }),
    ],
    [
      'a client who blocked the coach',
      () => world.db.blocks.push({ blocker_id: 'jordan', blocked_id: 'sam' }),
    ],
  ])('10. acceptance check 6: %s, the same words for every reason', async (_name, change) => {
    expect((await world.look()).status).toBe(200);
    change();
    expect(refusal(await world.look())).toEqual(NOT_FOR_THIS_COACH);
  });

  it('10. a coach of the team asks for the clients who were handed over, the head coach for all', async () => {
    Object.assign(world.user('jordan'), { coach_id: 'lee' });
    const pair = { head_coach_id: 'lee', sub_coach_id: 'sam' };
    world.db.subAssignments.push({ ...pair, client_id: 'jordan', unassigned_at: null });
    expect(refusal(await world.look())).toEqual(NOT_FOR_THIS_COACH);
    world.db.teamAssignments.push({ ...pair, archived_at: null });
    expect((await world.look()).status).toBe(200);
    expect((await world.look({ session_type_id: 'of-lee' }, 'lee')).status).toBe(200);
  });

  it.each([
    ['of another coach', 'of-lee'],
    ['archived', 'old'],
    ['unknown', 'nothing'],
    ['not given', ''],
  ])('10. a kind that is %s', async (_name, session_type_id) => {
    expect(refusal(await world.look({ session_type_id }))).toEqual(NO_KIND);
  });

  it('10. a welcome call cannot repeat, and a client has one at a time', async () => {
    const welcome = (count: string) => world.look({ session_type_id: 'welcome', count });
    expect((await welcome('1')).status).toBe(200);
    expect(refusal(await welcome('2'))).toEqual([400, undefined, 'A welcome call cannot repeat.']);
    world.add('ahead', nine(3), { client_id: 'jordan', session_type_id: 'welcome' });
    expect(refusal(await welcome('1'))).toEqual([
      409,
      'WELCOME_ALREADY_BOOKED',
      'This client already has a welcome call booked. Pick another appointment type.',
    ]);
  });

  it('10. from 5 minutes to 365 days from now', async () => {
    const from = async (minutes: number) =>
      refusal(await world.look({ start_at: iso(plus(NOW, minutes)) })).slice(0, 2);
    expect(await from(4)).toEqual([400, 'SESSION_IN_PAST']);
    expect(await from(5)).toEqual([200, undefined]);
    expect(await from(YEAR)).toEqual([200, undefined]);
    expect(await from(YEAR + 1)).toEqual([400, 'BEYOND_BOOKING_HORIZON']);
  });
});

describe('12. everything else as before', () => {
  it('12. a look writes nothing and takes no lock', async () => {
    world.add('lapsed', nine(0), { status: 'requested', request_expires_at: plus(NOW, -1) });
    const before = JSON.stringify(world.db.sessions);
    expect((await world.look({ count: '12' })).status).toBe(200);
    expect(JSON.stringify(world.db.sessions)).toBe(before);
    expect([world.audits, world.db.lockKeys]).toEqual([[], []]);
  });
});
