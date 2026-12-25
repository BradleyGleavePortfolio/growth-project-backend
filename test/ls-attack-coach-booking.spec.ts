// @ts-nocheck
/** Throwaway attack cases of seat LS. Never merge. */
import { NOW, PRESS, iso, nine, plus, samAndClients } from './utils/coach-booking-world';

let world: any;
beforeEach(async () => {
  world = await samAndClients();
});
afterEach(() => world.close());
const say = (line: string) => process.stdout.write(`\n● LS ${line}\n`);

// A calendar of its own: the rules of the United States written out, no formatter of the system.
const sundayOf = (y: number, month: number, nth: number) => {
  const first = new Date(Date.UTC(y, month - 1, 1)).getUTCDay();
  return 1 + ((7 - first) % 7) + 7 * (nth - 1);
};
const ZONES: Record<string, [number, boolean]> = {
  'America/Los_Angeles': [-8, true],
  'America/New_York': [-5, true],
  'America/Phoenix': [-7, false],
  'Pacific/Honolulu': [-10, false],
};
function utcOf(zone: string, y: number, m: number, d: number, minute: number): string {
  const [std, dst] = ZONES[zone];
  const local = Date.UTC(y, m - 1, d) + minute * 60_000; // the wall as if it were UTC
  const day = new Date(Date.UTC(y, m - 1, d));
  const wall = local;
  const from = Date.UTC(day.getUTCFullYear(), 2, sundayOf(day.getUTCFullYear(), 3, 2)) + 3 * 3_600_000;
  const to = Date.UTC(day.getUTCFullYear(), 10, sundayOf(day.getUTCFullYear(), 11, 1)) + 2 * 3_600_000;
  // Between 2:00 and 3:00 on the March night the standard offset gives the hour after the skip.
  const summer = dst && wall >= from && wall < to;
  return new Date(local - (std + (summer ? 1 : 0)) * 3_600_000).toISOString();
}
const rowOf = (zone: string, first: number[], minute: number, count: number) =>
  Array.from({ length: count }, (_, w) => {
    const day = new Date(Date.UTC(first[0], first[1] - 1, first[2] + 7 * w));
    return utcOf(zone, day.getUTCFullYear(), day.getUTCMonth() + 1, day.getUTCDate(), minute);
  });

describe('LS dates: twelve rows and more against a calendar written by hand', () => {
  it.each([
    ['LA Monday 9:00 over March 14', '2027-01-01T18:00:00Z', 'America/Los_Angeles', [2027, 3, 1], 540, 12],
    ['LA Monday 9:00 over November 7', '2027-06-01T18:00:00Z', 'America/Los_Angeles', [2027, 11, 1], 540, 12],
    ['NY Monday 17:30 over March 14', '2027-01-01T18:00:00Z', 'America/New_York', [2027, 3, 1], 1050, 12],
    ['NY Sunday 23:55 over November 7 and the year', '2027-06-01T18:00:00Z', 'America/New_York', [2027, 10, 31], 1435, 14],
    ['Phoenix 9:00 all year', '2027-01-01T18:00:00Z', 'America/Phoenix', [2027, 1, 4], 540, 52],
    ['Honolulu 18:00 all year', '2027-01-01T18:00:00Z', 'Pacific/Honolulu', [2027, 1, 5], 1080, 52],
    ['LA Sunday 2:30 AM over March 14', '2027-01-01T18:00:00Z', 'America/Los_Angeles', [2027, 2, 28], 150, 12],
    ['NY Sunday 2:30 AM over March 14', '2027-01-01T18:00:00Z', 'America/New_York', [2027, 2, 28], 150, 12],
    ['LA Sunday 1:30 AM over November 7', '2027-06-01T18:00:00Z', 'America/Los_Angeles', [2027, 10, 24], 90, 12],
    ['LA Saturday 23:45 to March 13', '2027-01-01T18:00:00Z', 'America/Los_Angeles', [2027, 2, 27], 1425, 12],
    ['LA Sunday 0:10 over March 14', '2027-01-01T18:00:00Z', 'America/Los_Angeles', [2027, 2, 28], 10, 12],
    ['LA Monday 9:00 over the year and March 12 2028', '2027-06-01T18:00:00Z', 'America/Los_Angeles', [2027, 11, 29], 540, 25],
    ['NY Friday 23:30 from December 31 over February 29', '2027-06-01T18:00:00Z', 'America/New_York', [2027, 12, 31], 1410, 14],
    ['LA Sunday 3:00 AM on March 14 itself', '2027-01-01T18:00:00Z', 'America/Los_Angeles', [2027, 3, 14], 180, 5],
  ])('%s', async (_name, now, zone, first: number[], minute, count) => {
    jest.setSystemTime(new Date(now));
    Object.assign(world.user('sam').coach_profile ?? {}, { timezone: zone });
    world.db.coachZones.set('sam', zone);
    world.db.availability = [];
    const want = rowOf(zone, first, minute, count);
    const { status, body } = await world.look({ start_at: want[0], count: `${count}` });
    expect(status).toBe(200);
    expect(body.dates.map((d: any) => d.start_at)).toEqual(want);
    const { status: made, body: booked } = await world.book({ starts: want });
    expect([made, booked.count, booked.last_start_at]).toEqual([201, count, want[count - 1]]);
    expect(world.db.sessions.map((s: any) => iso(s.start_at))).toEqual(want);
  });
});

describe('LS shapes: nothing ends in a 500 and nothing is written', () => {
  const T = iso(nine(0));
  it.each([
    ['starts an object with a length', { starts: { length: 1, 0: T } }],
    ['a list in the list', { starts: [[T]] }],
    ['an object in the list', { starts: [{ start_at: T }] }],
    ['true in the list', { starts: [true] }],
    ['a space behind', { starts: [`${T} `] }],
    ['a line behind', { starts: [`${T}\n`] }],
    ['hour 25', { starts: ['2027-01-04T25:00:00Z'] }],
    ['a second of 60', { starts: ['2027-01-04T16:59:60Z'] }],
    ['month 13', { starts: ['2027-13-04T17:00:00Z'] }],
    ['a year of six digits', { starts: ['+012027-01-04T17:00:00Z'] }],
    ['the year 0001', { starts: ['0001-01-04T17:00:00Z'] }],
    ['the year 9999', { starts: ['9999-01-04T17:00:00Z'] }],
    ['a millisecond', { starts: ['2027-01-04T17:00:00.001Z'] }],
    ['a tenth of a millisecond', { starts: ['2027-01-04T17:00:00.0004Z'] }],
    ['3,000 starts, inside the size of a body', { starts: Array(3000).fill(T) }],
    ['a list with holes and a start', { starts: [null, T] }],
    ['the client a list', { client_id: ['jordan'] }],
    ['the client an object', { client_id: { not: 'x' } }],
    ['the client a number', { client_id: 7 }],
    ['the client empty', { client_id: '' }],
    ['the kind a list', { session_type_id: ['strength'] }],
    ['the kind an object', { session_type_id: { contains: 'st' } }],
    ['the id a list', { id: [PRESS] }],
    ['the id with braces', { id: `{${PRESS}}` }],
    ['a mark of its own', { series_id: PRESS }],
    ['a coach of its own', { coach_id: 'lee' }],
    ['a status of its own', { status: 'completed' }],
    ['an end of its own', { end_at: T }],
    ['a length of its own', { duration_minutes: 600 }],
    ['a prototype', JSON.parse('{"__proto__": {"role": "owner"}, "x": 1}')],
  ])('%s', async (name, more) => {
    const { status, body } = await world.book(more);
    if (name !== 'a tenth of a millisecond') {
      expect(status).toBeGreaterThanOrEqual(400);
      expect(status).toBeLessThan(500);
      expect(world.db.sessions).toEqual([]);
      expect(world.inbox).toEqual([]);
    } else say(`a tenth of a millisecond: ${status} ${world.db.sessions.map((s: any) => iso(s.start_at))}`);
    void body;
  });

  it('February 30 is read as a day or refused, never half', async () => {
    const { status } = await world.book({ starts: ['2027-02-30T17:00:00Z'] });
    say(`February 30: ${status} ${world.db.sessions.map((s: any) => iso(s.start_at))}`);
    expect(status).toBeLessThan(500);
  });

  it.each([
    ['start_at as a list', 'start_at[]=2027-01-04T17:00:00Z&client_id=jordan&session_type_id=strength&count=1'],
    ['client as an object', 'client_id[not]=x&session_type_id=strength&start_at=2027-01-04T17:00:00Z&count=1'],
    ['count in another script', 'client_id=jordan&session_type_id=strength&start_at=2027-01-04T17:00:00Z&count=%D9%A1'],
    ['count 1e1', 'client_id=jordan&session_type_id=strength&start_at=2027-01-04T17:00:00Z&count=1e1'],
    ['count 007', 'client_id=jordan&session_type_id=strength&start_at=2027-01-04T17:00:00Z&count=007'],
    ['count with a line behind', 'client_id=jordan&session_type_id=strength&start_at=2027-01-04T17:00:00Z&count=1%0A'],
  ])('look: %s', async (_name, query) => {
    const { status } = await world.ask(query, 'sam');
    expect(status).toBeGreaterThanOrEqual(400);
    expect(status).toBeLessThan(500);
  });
});

describe('LS who: another tenant learns nothing', () => {
  const strip = ({ status, body }: any) => {
    const { timestamp, path, requestId, request_id, correlation_id, correlationId, ...rest } = body;
    return JSON.stringify([status, rest]);
  };
  it('one answer, byte for byte, for a stranger, nobody, a coach, a block on either side, in look and press', async () => {
    const answers = async (client_id: string) => [
      strip(await world.look({ client_id })),
      strip(await world.book({ client_id })),
    ];
    const seen = new Set<string>();
    for (const id of ['bo', 'nobody', 'lee', 'olly', 'sam', '']) for (const a of await answers(id)) seen.add(a);
    world.db.blocks.push({ blocker_id: 'jordan', blocked_id: 'sam' });
    for (const a of await answers('jordan')) seen.add(a);
    world.db.blocks.length = 0;
    world.db.blocks.push({ blocker_id: 'sam', blocked_id: 'jordan' });
    for (const a of await answers('jordan')) seen.add(a);
    say(`refusals seen: ${[...seen].join(' | ')}`);
    expect(seen.size).toBe(1);
    expect(world.db.sessions).toEqual([]);
  });

  it('a block with the head coach counts for a coach of the team, and an ended seat ends the right', async () => {
    Object.assign(world.user('jordan'), { coach_id: 'lee' });
    const pair = { head_coach_id: 'lee', sub_coach_id: 'sam' };
    const handed: any = { ...pair, client_id: 'jordan', unassigned_at: null };
    const seat: any = { ...pair, archived_at: null };
    world.db.subAssignments.push(handed);
    world.db.teamAssignments.push(seat);
    world.db.blocks.push({ blocker_id: 'jordan', blocked_id: 'lee' });
    expect((await world.book()).status).toBe(403);
    world.db.blocks.length = 0;
    seat.archived_at = NOW;
    expect((await world.book()).status).toBe(403);
    seat.archived_at = null;
    handed.unassigned_at = NOW;
    expect((await world.book()).status).toBe(403);
    handed.unassigned_at = null;
    expect((await world.book()).status).toBe(201);
  });

  it('the kind changes between look and press: archived, a welcome call, longer, another zone', async () => {
    const kind = world.db.sessionTypes[0];
    const weeks = [0, 7, 14].map((d) => iso(nine(d)));
    expect((await world.look({ count: '3' })).status).toBe(200);
    kind.is_welcome = true;
    expect((await world.book({ starts: weeks })).body.message).toBe('A welcome call cannot repeat.');
    kind.is_welcome = false;
    kind.archived_at = NOW;
    expect((await world.book({ starts: weeks })).body.code).toBe('SESSION_TYPE_UNAVAILABLE');
    kind.archived_at = null;
    kind.duration_minutes = 120;
    world.add('of-ana', plus(nine(7), 90));
    const { body } = await world.book({ starts: weeks });
    expect(body.starts).toEqual([iso(nine(7))]);
    expect(world.db.sessions).toHaveLength(1);
    Object.assign(world.user('sam').coach_profile ?? {}, { timezone: 'America/Phoenix' });
    expect((await world.book({ starts: [63, 70].map((d) => iso(nine(d))) })).body.code).toBe('INVALID_TIME');
  });
});

describe('LS twice', () => {
  const weeks = (from: number, n: number) => Array.from({ length: n }, (_, w) => iso(nine((from + w) * 7)));
  it('two presses with two ids at once: one stands, the other names every one of the same dates', async () => {
    const other = PRESS.replace('5b0e', '5b0f');
    const both = await Promise.all([
      world.book({ starts: weeks(0, 6) }),
      world.book({ id: other, starts: weeks(3, 6) }),
    ]);
    const lost = both.find((r: any) => r.status === 409);
    expect(both.map((r: any) => r.status).sort()).toEqual([201, 409]);
    expect(lost.body.starts).toEqual(weeks(3, 3));
    expect([world.db.sessions.length, world.inbox.length]).toEqual([6, 1]);
  });

  it('the id in capitals is another id: the press names its own dates and books nothing', async () => {
    expect((await world.book({ starts: weeks(0, 2) })).status).toBe(201);
    const again = await world.book({ id: PRESS.toUpperCase(), starts: weeks(0, 2) });
    say(`the id in capitals: ${again.status} ${again.body.code} ${again.body.starts?.length}`);
    expect(world.db.sessions).toHaveLength(2);
    expect(world.inbox).toHaveLength(1);
  });

  it('an id that belongs to another coach against a free one: what the two answers show', async () => {
    world.add(PRESS, nine(3), { coach_id: 'lee', client_id: 'bo' });
    const past = [iso(plus(NOW, 1))];
    const free = PRESS.replace('5b0e', '5b0f');
    const a = await world.book({ starts: past });
    const b = await world.book({ id: free, starts: past });
    say(`probe with a start too near: foreign id ${a.status} ${a.body.code}, free id ${b.status} ${b.body.code}`);
    expect(JSON.stringify(a.body)).not.toMatch(/lee|bo\b|exist|used/i);
  });
});

describe('LS a request whose answer time passes while the press waits for the lock', () => {
  it('what the coach reads, and that the next press books', async () => {
    const request = world.add('asked', nine(7), { status: 'requested' });
    request.request_expires_at = plus(NOW, 1);
    const table = world.db.coachingSession;
    const real = table.findUnique;
    table.findUnique = async (args: any) => {
      jest.setSystemTime(plus(NOW, 2)); // the wait
      return real(args);
    };
    const first = await world.book({ starts: [iso(nine(0)), iso(nine(7))] });
    table.findUnique = real;
    say(`lapse during the wait: ${first.status} ${first.body.code} starts=${JSON.stringify(first.body.starts)} ${first.body.message}`);
    expect(world.db.sessions.filter((s: any) => s.client_id === 'jordan')).toEqual([]);
    const second = await world.book({ starts: [iso(nine(0)), iso(nine(7))] });
    expect(second.status).toBe(201);
  });
});

describe('LS what stands around it', () => {
  it('a cancel of what follows, pressed on a session of three weeks ago', async () => {
    const starts = [0, 7, 14, 21, 28, 35].map((d) => iso(nine(d)));
    expect((await world.book({ starts })).status).toBe(201);
    jest.setSystemTime(plus(nine(21), 24 * 60));
    const cut = await world.post(`sessions/${PRESS}/cancel`, { following: true }, 'sam');
    say(`cancel from a past one: ${cut.status} ${world.db.sessions.map((s: any) => `${iso(s.start_at).slice(5, 10)} ${s.status}`).join(', ')} / ${world.inbox[1]?.body}`);
  });

  it('nothing of a name, a kind or a number is in the push', async () => {
    world.db.sessionTypes[0].name = 'Divorce coaching';
    await world.book({ starts: [iso(nine(0)), iso(nine(7)), iso(nine(14))] });
    const text = JSON.stringify(world.pushes.map(({ title, body }: any) => ({ title, body })));
    say(`all keys of the queued push: ${Object.keys(world.pushes[0])} payload=${JSON.stringify(world.pushes[0].data ?? world.pushes[0].payload)}`);
    expect(text).not.toMatch(/Sam|Divorce|\b3\b|every/);
    expect(JSON.stringify(world.audits)).not.toMatch(/Jordan|Divorce|"Sam"/);
    say(`push: ${text}`);
  });

  it('the answer holds no mark and no other client', async () => {
    world.add('of-ana', nine(3));
    const { body } = await world.book({ starts: [iso(nine(0)), iso(nine(7))] });
    expect(JSON.stringify(body)).not.toMatch(/series_id|ana/i);
    expect(Object.keys(body).sort()).toEqual(['count', 'last_start_at', 'session']);
  });

  it('the words at their longest, in every zone with a long name and every weekday', async () => {
    Object.assign(world.user('sam'), { name: 'W'.repeat(40) });
    world.db.sessionTypes[0].name = 'k'.repeat(60);
    let longest = 0;
    world.db.coachZones.set('sam', 'America/Phoenix');
    for (const zone of ['Asia/Kolkata', 'Asia/Kathmandu', 'America/St_Johns', 'Australia/Lord_Howe', 'Pacific/Chatham', 'Europe/London']) {
      world.db.suppliedZones.set('jordan', zone);
      for (const count of [1, 50]) {
        for (let day = 0; day < 7; day++) {
          world.db.sessions = [];
          world.inbox.length = 0;
          const first = plus(new Date('2027-01-06T06:59:00Z'), day * 24 * 60);
          const starts = Array.from({ length: count }, (_, w) => iso(plus(first, w * 7 * 24 * 60)));
          Object.assign(world.user('sam').coach_profile ?? {}, { timezone: 'America/Phoenix' });
          const r = await world.book({ starts });
          expect(r.status).toBe(201);
          const text = world.inbox[0].body;
          expect(text).toMatch(/\.$/);
          expect(text).toContain('W'.repeat(32));
          if (count === 1) expect(text).toContain('k'.repeat(60));
          longest = Math.max(longest, text.length);
        }
      }
    }
    say(`the longest notice: ${longest}`);
    expect(longest).toBeLessThanOrEqual(160);
  });

  it('the weekday is the one of the client, also where the day of UTC is another', async () => {
    for (const [zone, day] of [['America/Los_Angeles', 'Monday'], ['America/New_York', 'Monday'], ['Asia/Tokyo', 'Tuesday']]) {
      world.db.sessions = [];
      world.inbox.length = 0;
      world.db.suppliedZones.set('jordan', zone);
      const six = plus(nine(0), 9 * 60); // Monday 6 PM in Los Angeles, Tuesday 2 AM in UTC
      expect((await world.book({ starts: [iso(six), iso(plus(six, 7 * 24 * 60))] })).status).toBe(201);
      say(`weekday in ${zone}: ${world.inbox[0].body}`);
      expect(world.inbox[0].body).toContain(`every ${day}.`);
    }
  });

  it('a name with a face at the cut, and a kind with spaces', async () => {
    Object.assign(world.user('sam'), { name: `${'a'.repeat(31)}\u{1F600} Smith` });
    world.db.sessionTypes[0].name = '  PT  ';
    await world.book();
    const text = world.inbox[0].body;
    say(`a cut face: ${JSON.stringify(text)} wellFormed=${text.isWellFormed?.()}`);
  });

  it('what 52 dates cost with 400 pieces of time off and 2,900 sessions, in the pure part alone', async () => {
    for (let i = 0; i < 400; i++) {
      const day = iso(plus(NOW, (i % 364) * 24 * 60)).slice(0, 10);
      world.db.addOverride({ coach_id: 'sam', date: day, kind: 'block', start_minute: 1300, end_minute: 1310 });
    }
    for (let i = 0; i < 2900; i++) world.add(`s${i}`, plus(new Date('2027-01-02T04:00:00Z'), i * 180), { end_at: plus(new Date('2027-01-02T04:00:00Z'), i * 180 + 30) });
    const t0 = process.hrtime.bigint();
    const { body } = await world.look({ count: '52' });
    say(`52 dates: ${body.dates.length} in ${Number(process.hrtime.bigint() - t0) / 1e6} ms`);
  });
});
