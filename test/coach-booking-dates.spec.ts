/**
 * SESSIONS-REPEAT-BE (#203-E205, #203-E207, d114): the dates of a row that
 * repeats every week, what stands on each of them, and which are left out, read
 * from GET /scheduling/coach/bookings/dates (test/utils/coach-booking-world.ts).
 * The number in a name is the point of the order it holds. Who may ask, and for
 * whom, is in scheduling-coach-booking.spec.ts.
 */
import { NOW, iso, nine, plus, samAndClients } from './utils/coach-booking-world';

let world: Awaited<ReturnType<typeof samAndClients>>;
beforeEach(async () => {
  world = await samAndClients();
});
afterEach(() => world.close());

/** The starts of `count` sessions from `first`. */
const starts = async (first: string, count: number) =>
  (await world.look({ start_at: first, count: `${count}` })).body.dates.map((d) => d.start_at);
/** What each date of `count` sessions from Monday, January 4 at 9:00 says. */
const states = async (count: number, first = iso(nine(0))) =>
  (await world.look({ start_at: first, count: `${count}` })).body.dates.map(
    (d) => `${d.state}${d.skipped ? ' left out' : ''}`,
  );
/** What the wall clock of `tz` shows, read without the code under test. */
const wall = (start: string, tz: string) =>
  new Intl.DateTimeFormat('en-US', {
    timeZone: tz,
    weekday: 'short',
    hour: 'numeric',
    minute: '2-digit',
  })
    .format(new Date(start))
    // Which marks stand between the two is up to the version of the formatter.
    .replace(/[,\s\u202f]+/g, ' ');

describe('2. a row keeps the time on the wall of the coach', () => {
  // Monday, March 1, 2027 at 9:00. In the United States the clocks go forward
  // on March 14 and back on November 7; Phoenix and Honolulu do not change.
  it.each([
    ['America/Los_Angeles', 17, 16, 16, 17],
    ['America/New_York', 14, 13, 13, 14],
    ['America/Phoenix', 16, 16, 16, 16],
    ['Pacific/Honolulu', 19, 19, 19, 19],
  ])('2. %s: Monday 9:00 stays Monday 9:00 over March 14 and November 7', async (tz, ...utc) => {
    Object.assign(world.user('sam').coach_profile ?? {}, { timezone: tz });
    const row = await starts(`2027-03-01T${utc[0]}:00:00.000Z`, 40);
    expect(row).toHaveLength(40);
    expect([row[1], row[2], row[35], row[36]]).toEqual([
      `2027-03-08T${utc[0]}:00:00.000Z`,
      `2027-03-15T${utc[1]}:00:00.000Z`,
      `2027-11-01T${utc[2]}:00:00.000Z`,
      `2027-11-08T${utc[3]}:00:00.000Z`,
    ]);
    expect([...new Set(row.map((start) => wall(start, tz)))]).toEqual(['Mon 9:00 AM']);
  });

  it('2. 2:30 AM on March 14 does not exist: that one session is at 3:30, the next at 2:30 again', async () => {
    const row = await starts('2027-02-28T10:30:00.000Z', 4);
    expect(row.map((start) => wall(start, 'America/Los_Angeles'))).toEqual([
      'Sun 2:30 AM',
      'Sun 2:30 AM',
      'Sun 3:30 AM',
      'Sun 2:30 AM',
    ]);
  });

  it('2. 1:30 AM is there twice on November 7: a row takes the first, a first start stays as it was picked', async () => {
    expect(await starts('2027-10-31T08:30:00.000Z', 2)).toEqual([
      '2027-10-31T08:30:00.000Z',
      '2027-11-07T08:30:00.000Z',
    ]);
    expect(await starts('2027-11-07T09:30:00.000Z', 2)).toEqual([
      '2027-11-07T09:30:00.000Z',
      '2027-11-14T09:30:00.000Z',
    ]);
  });

  it('2. 11:30 PM on a Monday stays on the Monday of the coach, also when UTC says Tuesday', async () => {
    expect(await starts('2027-03-09T07:30:00.000Z', 2)).toEqual([
      '2027-03-09T07:30:00.000Z',
      '2027-03-16T06:30:00.000Z',
    ]);
  });
});

describe('4. what stands on a date: the first that is true', () => {
  const booked = (from: number, minutes: number) =>
    void world.add('of-ana', plus(nine(0), from), { end_at: plus(nine(0), from + minutes) });
  const piece = (kind: 'block' | 'extra', from: number, to: number, date = '2027-01-04') =>
    world.db.addOverride({
      coach_id: 'sam',
      date,
      kind,
      start_minute: from * 60,
      end_minute: to * 60,
    });
  const noHours = () => void (world.db.availability = []);
  const off = () => world.dayOff('2027-01-04');

  it.each<[string, string, Array<() => void>]>([
    ['free and inside the hours', 'open', []],
    ['a session over the first half', 'taken left out', [() => booked(-30, 60)]],
    ['a session over the last minute', 'taken left out', [() => booked(59, 30)]],
    ['a session that ends when it starts', 'open', [() => booked(-60, 60)]],
    ['a session that starts when it ends', 'open', [() => booked(60, 60)]],
    ['a day off', 'time_off', [off]],
    ['a blocked piece over a part of it', 'time_off', [() => piece('block', 9.5, 12)]],
    ['a blocked piece that ends when it starts', 'open', [() => piece('block', 8, 9)]],
    ['a day off on the next day', 'open', [() => world.dayOff('2027-01-05')]],
    ['no weekly hours', 'outside_hours', [noHours]],
    [
      'hours that end inside it',
      'outside_hours',
      [noHours, () => world.db.addWindow('sam', 1, 8 * 60, 9.5 * 60)],
    ],
    ['taken on a day off', 'taken left out', [() => booked(0, 60), off]],
    ['a day off without weekly hours', 'time_off', [noHours, off]],
    ['extra hours on a day off', 'open', [off, () => piece('extra', 9, 11)]],
    ['extra hours outside the weekly ones', 'open', [noHours, () => piece('extra', 9, 11)]],
  ])('4. %s: %s', async (_name, state, changes) => {
    changes.forEach((change) => change());
    expect((await states(1))[0]).toBe(state);
  });

  it('4. a session over midnight into a day off is time off', async () => {
    world.dayOff('2027-01-05');
    expect(await states(1, '2027-01-05T07:30:00.000Z')).toEqual(['time_off']);
  });

  it('4. a blocked piece from 2:30 to 3:00 AM on March 14 is none: the clocks skip it', async () => {
    Object.assign(world.db.sessionTypes[0], { duration_minutes: 90 });
    piece('block', 2.5, 3, '2027-03-14');
    expect(await states(1, '2027-03-14T09:30:00.000Z')).toEqual(['outside_hours']);
  });

  it('4. taken_by is the earlier one when two sessions stand on it', async () => {
    world.add('second', plus(nine(0), 15), { client_id: 'jordan', end_at: plus(nine(0), 45) });
    world.add('first', plus(nine(0), -30), { end_at: plus(nine(0), 15) });
    // A database gives rows that nobody sorted in any order.
    const { findMany } = world.db.coachingSession;
    Object.assign(world.db.coachingSession, {
      findMany: async (args: Parameters<typeof findMany>[0]) => (await findMany(args)).reverse(),
    });
    const { body } = await world.look();
    expect(body.dates[0].taken_by).toEqual({
      client_name: 'Ana',
      start_at: iso(plus(nine(0), -30)),
      end_at: iso(plus(nine(0), 15)),
    });
  });
});

describe('5. which dates are left out, and where the list ends', () => {
  it('5. a taken date is always left out, a day off only after the first one; the list goes on for each', async () => {
    world.dayOff('2027-01-04');
    world.dayOff('2027-01-18');
    world.add('of-ana', nine(7));
    expect(await states(3)).toEqual([
      'time_off',
      'taken left out',
      'time_off left out',
      'open',
      'open',
    ]);
    expect(await starts(iso(nine(0)), 3)).toEqual([0, 7, 14, 21, 28].map((d) => iso(nine(d))));
  });

  it('5. a time that is taken does not count, also when one session is asked for', async () => {
    world.add('of-ana', nine(0));
    expect(await states(1)).toEqual(['taken left out', 'open']);
  });

  it('5. outside the hours is never left out', async () => {
    world.db.availability = [];
    expect(await states(3)).toEqual(['outside_hours', 'outside_hours', 'outside_hours']);
  });

  it('5. it never goes past 365 days from now: fewer than asked, and never more than 53', async () => {
    // Monday, December 20 and 27, 2027; January 3, 2028 is 367 days from now.
    expect(await starts('2027-12-20T17:00:00.000Z', 12)).toEqual([
      '2027-12-20T17:00:00.000Z',
      '2027-12-27T17:00:00.000Z',
    ]);
    // The longest list there is: 53 weekly dates, so the 104 of the order are never passed.
    world.add('all-year', NOW, { end_at: plus(NOW, 400 * 24 * 60) });
    expect(await states(52, iso(plus(NOW, 5)))).toEqual(Array(53).fill('taken left out'));
  });
});
