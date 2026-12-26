/** Review seat LS, round 1, growth-project-backend#1440: attacks on the clock of a coach's calendar. Never merge. */
import { randomUUID } from 'crypto';
import { NotificationsService } from '../../src/notifications/notifications.service';
import { resolveRecipientTimeZoneWithSource } from '../../src/notifications/recipient-timezone';
import { PrismaService } from '../../src/prisma.service';
import { openScheduling } from '../utils/coach-booking-world';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl({ required: true });
const DAY = 86_400_000;
const REFUSAL = 'Time zone must be a city the calendar knows, such as America/New_York.';
const [HALIFAX, PHOENIX, HONOLULU] = ['America/Halifax', 'America/Phoenix', 'Pacific/Honolulu'];
const say = (line: string) => void process.stdout.write(`LS1440 ${line}\n`);
const inZone = (at: string, timeZone: string) => {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  }).formatToParts(new Date(at));
  const p = Object.fromEntries(parts.map((x) => [x.type, x.value]));
  return { day: `${p.year}-${p.month}-${p.day}`, clock: `${p.hour}:${p.minute}` };
};
const knows = (tz: string) => {
  try {
    return !!new Intl.DateTimeFormat('en-US', { timeZone: tz });
  } catch {
    return false;
  }
};

describe('LS 1440', () => {
  const statements: string[] = [];
  const prisma = new PrismaService({
    datasources: { db: { url: DB_URL.replace('connection_limit=1', 'connection_limit=8') } },
    log: [{ emit: 'event', level: 'query' }],
  });
  const phone = new NotificationsService(prisma);
  let server: Awaited<ReturnType<typeof openScheduling>>;

  const person = async (role: 'coach' | 'student' | 'owner', coach_id: string | null = null) => {
    const id = randomUUID();
    const email = `${id}@example.test`;
    await prisma.user.create({ data: { id, supabase_id: id, email, name: 'Lee', role, coach_id } });
    return id;
  };
  const coachOf = async (zone: string | null = null, days = [0, 1, 2, 3, 4, 5, 6]) => {
    const id = await person('coach');
    await prisma.coachProfile.create({
      data: { user_id: id, invite_code: id.slice(0, 13), timezone: zone },
    });
    await prisma.coachAvailability.createMany({
      data: days.map((day_of_week) => ({
        coach_id: id,
        day_of_week,
        start_minute: 540,
        end_minute: 1020,
      })),
    });
    return id;
  };
  const home = async (user_id: string) =>
    (await prisma.coachProfile.findUnique({ where: { user_id } }))?.timezone;
  const given = (user_id: string) => prisma.notificationPreferences.findUnique({ where: { user_id } });
  const slots = async (coach: string, who: string, from: Date, days: number) => {
    const q = new URLSearchParams({
      from: from.toISOString(),
      to: new Date(from.getTime() + days * DAY).toISOString(),
    });
    const { status, body } = await server.call('GET', `coaches/${coach}/open-slots?${q}`, who);
    return { status, zone: body.timezone as string, slots: (body.slots ?? []) as Array<{ start_at: string; end_at: string }> };
  };
  const options = (who: string, change: object) => server.call('PATCH', 'coach/booking-options', who, change);
  const kindOf = async (coach_id: string) =>
    (await prisma.sessionType.create({ data: { coach_id, name: 'Strength', duration_minutes: 60, auto_approve: true } })).id;

  beforeAll(async () => {
    jest.useFakeTimers({
      now: new Date('2027-03-08T15:00:00.000Z'),
      doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'],
    });
    Reflect.apply(prisma.$on, prisma, ['query', (e: { query: string }) => void statements.push(e.query)]);
    server = await openScheduling(prisma, (id) => prisma.user.findUnique({ where: { id } }), []);
  });
  afterAll(async () => {
    await server?.close();
    jest.useRealTimers();
    await prisma.$disconnect();
  });

  it.each([
    [HALIFAX, HONOLULU],
    [PHOENIX, 'America/New_York'],
    ['America/Anchorage', 'Europe/London'],
    ['America/St_Johns', 'Asia/Tokyo'],
    ['Europe/London', 'America/Los_Angeles'],
    ['Australia/Sydney', 'America/Chicago'],
    ['Asia/Kolkata', 'America/Denver'],
    ['America/Santiago', 'Europe/Madrid'],
  ])('hours: 9 to 5 in %s, with the phone in %s, on the days of every change of 2027', async (zone, away) => {
    const coach = await coachOf();
    const client = await person('student', coach);
    jest.setSystemTime(new Date('2027-03-08T15:00:00.000Z'));
    await phone.setTimeZone(coach, zone, 'device');
    await phone.setTimeZone(coach, away, 'device');
    const per = new Set<number>();
    for (const change of ['2027-03-14', '2027-03-28', '2027-04-04', '2027-09-05', '2027-10-03', '2027-10-31', '2027-11-07']) {
      const noon = Date.parse(`${change}T12:00:00.000Z`);
      jest.setSystemTime(new Date(noon - 5 * DAY));
      const got = await slots(coach, client, new Date(noon - 3 * DAY), 6);
      expect([got.status, got.zone]).toEqual([200, zone]);
      for (const shift of [-1, 0, 1]) {
        const day = new Date(noon + shift * DAY).toISOString().slice(0, 10);
        const of = got.slots.filter((s) => inZone(s.start_at, zone).day === day);
        expect([day, inZone(of[0].start_at, zone).clock, inZone(of[of.length - 1].end_at, zone).clock]).toEqual([day, '09:00', '17:00']);
        per.add(of.length);
      }
    }
    expect(per.size).toBe(1);
    expect(await home(coach)).toBe(zone);
  });

  it('words: none of them makes the hours fail, a refused one leaves nothing', async () => {
    jest.setSystemTime(new Date('2027-06-07T12:00:00.000Z'));
    const words = [
      'EST', 'PST', 'BST', 'CEST', 'Eastern Standard Time', '+05:00', 'GMT-05:00', 'Etc/GMT+5', 'america/halifax', ' America/Halifax ',
      'America/Halifax\u0000', 'posix/America/New_York', 'Mars/Olympus', 'A'.repeat(5000), 'UTC', 'Etc/Greenwich', 'null', 'US/Eastern', "x'; --",
    ];
    for (const word of words) {
      const [one, two, three] = [await coachOf(), await coachOf(), await coachOf()];
      const put = await phone.setTimeZone(one, word).then((r) => `stored ${r.stored}`, (e) => `refused ${e.response?.code ?? e.name}`);
      const patch = await phone.updatePreferences(two, { timezone: word }).then(() => 'saved', (e) => `refused ${e.response?.code ?? e.name}`);
      const own = await options(three, { time_zone: word });
      const homes = [await home(one), await home(two), await home(three)];
      say(`word ${JSON.stringify(word.slice(0, 24))}: PUT ${put}, PATCH ${patch}, options ${own.status}, home ${JSON.stringify(homes)}`);
      if (own.status !== 200) expect([own.status, own.body.message, homes[2]]).toEqual([400, REFUSAL, null]);
      if (put !== 'stored true') expect([homes[0], (await given(one))?.timezone]).toEqual([null, undefined]);
      for (const h of homes) expect(h === null || knows(String(h))).toBe(true);
      for (const id of [one, two, three]) {
        const got = await slots(id, id, new Date('2027-06-09T00:00:00.000Z'), 2);
        expect(got.status).toBe(200);
        expect(got.slots.length).toBeGreaterThan(0);
      }
    }
    const coach = await coachOf(HALIFAX);
    for (const time_zone of [[PHOENIX], { a: PHOENIX }, true, 5, null, [], '   ']) {
      const { status, body } = await options(coach, { time_zone, buffer_after_minutes: 30 });
      expect([status, body.message]).toEqual([400, REFUSAL]);
    }
    const row = await prisma.coachProfile.findUnique({ where: { user_id: coach } });
    expect([row?.timezone, row?.booking_buffer_after_min]).toEqual([HALIFAX, 0]);
  });

  it('others: no client, no other coach and no owner moves the zone', async () => {
    const [kim, lou] = [await coachOf(HALIFAX), await coachOf()];
    const [ana, boss] = [await person('student', kim), await person('owner')];
    await phone.setTimeZone(ana, HONOLULU);
    await phone.updatePreferences(ana, { timezone: PHOENIX });
    expect((await options(ana, { time_zone: PHOENIX })).status).toBe(403);
    expect((await options(boss, { time_zone: PHOENIX })).status).toBe(403);
    expect((await options(lou, { time_zone: PHOENIX })).status).toBe(200);
    expect((await options(lou, { time_zone: PHOENIX, coach_id: kim })).status).toBe(400);
    expect((await options(lou, { time_zone: PHOENIX, user_id: kim })).status).toBe(400);
    expect([await home(kim), await home(lou), await home(ana), await home(boss)]).toEqual([HALIFAX, PHOENIX, undefined, undefined]);
  });

  it('a zone the database holds and the server does not know gives way, in reading and in keeping', async () => {
    const [coach, other] = [await coachOf(), await coachOf('Eastern')];
    for (const user_id of [coach, other]) {
      await prisma.notificationPreferences.create({
        data: { user_id, timezone: 'posix/America/New_York', timezone_updated_at: new Date() },
      });
      expect((await slots(user_id, user_id, new Date('2027-06-09T00:00:00.000Z'), 2)).zone).toBe('America/Los_Angeles');
      await phone.setTimeZone(user_id, HALIFAX);
      expect(await home(user_id)).toBe(HALIFAX);
    }
  });

  it('two first zones in one moment, by two ways, and the coach who says it in the same moment', async () => {
    for (let i = 0; i < 12; i++) {
      const [coach, clear] = [await coachOf(), await coachOf()];
      await Promise.all([
        phone.setTimeZone(coach, HALIFAX),
        phone.updatePreferences(coach, { timezone: PHOENIX }),
        phone.setTimeZone(coach, HALIFAX),
      ]);
      const kept = await home(coach);
      expect([HALIFAX, PHOENIX]).toContain(kept);
      await phone.updatePreferences(coach, { timezone: HONOLULU });
      expect(await home(coach)).toBe(kept);
      const [, said] = await Promise.all([
        phone.setTimeZone(clear, HALIFAX),
        options(clear, { time_zone: PHOENIX }),
        phone.updatePreferences(clear, { timezone: HONOLULU }),
      ]);
      expect([said.status, said.body.time_zone, await home(clear)]).toEqual([200, PHOENIX, PHOENIX]);
    }
  });

  it('a first zone in a save that the database refuses leaves nothing; the next one is kept', async () => {
    const coach = await coachOf();
    await prisma.$executeRawUnsafe(
      `CREATE FUNCTION ls_no() RETURNS trigger LANGUAGE plpgsql AS $$ BEGIN IF NEW.user_id = '${coach}' THEN RAISE EXCEPTION 'no'; END IF; RETURN NEW; END $$`,
    );
    await prisma.$executeRawUnsafe(
      'CREATE TRIGGER ls_no BEFORE INSERT OR UPDATE ON "NotificationPreferences" FOR EACH ROW EXECUTE FUNCTION ls_no()',
    );
    await expect(phone.setTimeZone(coach, HALIFAX)).rejects.toThrow();
    await expect(phone.updatePreferences(coach, { timezone: HALIFAX })).rejects.toThrow();
    expect(await home(coach)).toBeNull();
    await prisma.$executeRawUnsafe('DROP TRIGGER ls_no ON "NotificationPreferences"');
    await phone.setTimeZone(coach, PHOENIX);
    expect(await home(coach)).toBe(PHOENIX);
  });

  it('the options change while a client books: booked where asked, or refused, and nothing else', async () => {
    jest.setSystemTime(new Date('2027-06-07T12:00:00.000Z'));
    const coach = await coachOf(HALIFAX);
    const client = await person('student', coach);
    const kind = await kindOf(coach);
    const tally: Record<string, number> = {};
    for (let i = 0; i < 16; i++) {
      await options(coach, { time_zone: HALIFAX });
      const day = `2027-06-${String(9 + i).padStart(2, '0')}`;
      const ask = { coach_id: coach, session_type_id: kind, title: 'Strength', start_at: `${day}T12:00:00.000Z`, end_at: `${day}T13:00:00.000Z` };
      const wait = new Promise((r) => setTimeout(r, i * 2));
      const [booked, saved] = await Promise.all([server.post('sessions', ask, client), wait.then(() => options(coach, { time_zone: PHOENIX }))]);
      expect(saved.status).toBe(200);
      const key = `${booked.status} ${booked.body.code ?? ''}`.trim();
      tally[key] = (tally[key] ?? 0) + 1;
      if (booked.status === 201) expect(new Date(booked.body.start_at).toISOString()).toBe(ask.start_at);
    }
    say(`book against change ${JSON.stringify(tally)}`);
    expect(Object.keys(tally).every((k) => k === '201' || k === '409 SLOT_UNAVAILABLE')).toBe(true);
    const rows = await prisma.coachingSession.findMany({ where: { coach_id: coach } });
    expect(rows).toHaveLength(tally['201'] ?? 0);
    for (const r of rows) expect(inZone(r.start_at.toISOString(), HALIFAX).clock).toBe('09:00');
  });

  it('a change on a day with sessions, a row over the November change and a full day: every row stays as it is', async () => {
    jest.setSystemTime(new Date('2027-10-25T10:00:00.000Z'));
    const coach = await coachOf(HALIFAX);
    const client = await person('student', coach);
    const kind = await kindOf(coach);
    expect((await options(coach, { daily_max_sessions: 2 })).status).toBe(200);
    const id = randomUUID();
    const starts = ['2027-10-25T12:00:00.000Z', '2027-11-01T12:00:00.000Z', '2027-11-08T13:00:00.000Z', '2027-11-15T13:00:00.000Z'];
    const row = await server.book({ id, client_id: client, session_type_id: kind, starts }, coach);
    expect([row.status, row.body.count]).toEqual([201, 4]);
    const ask = (start_at: string, end_at: string) => server.post('sessions', { coach_id: coach, session_type_id: kind, title: 'S', start_at, end_at }, client);
    const second = await ask('2027-10-25T14:00:00.000Z', '2027-10-25T15:00:00.000Z');
    expect(second.status).toBe(201);
    expect((await ask('2027-10-25T17:00:00.000Z', '2027-10-25T18:00:00.000Z')).body.code).toBeTruthy();
    await new Promise((r) => setTimeout(r, 1500)); // the work after the answers
    const all = () => prisma.coachingSession.findMany({ where: { coach_id: coach }, orderBy: { start_at: 'asc' } });
    const before = await all();
    await phone.setTimeZone(coach, HONOLULU);
    expect((await options(coach, { time_zone: PHOENIX })).body.time_zone).toBe(PHOENIX);
    await phone.setTimeZone(coach, 'Asia/Tokyo');
    expect(await all()).toEqual(before);
    // The same instants are held: 7 AM in Phoenix is outside the hours, 10 AM there on the day of two sessions is full.
    const got = await slots(coach, client, new Date('2027-10-25T10:00:00.000Z'), 14);
    expect(got.zone).toBe(PHOENIX);
    const today = got.slots.filter((s) => inZone(s.start_at, PHOENIX).day === '2027-10-25');
    expect(today).toEqual([]);
    const next = got.slots.filter((s) => inZone(s.start_at, PHOENIX).day === '2027-10-26');
    expect([inZone(next[0].start_at, PHOENIX).clock, inZone(next[next.length - 1].end_at, PHOENIX).clock]).toEqual(['09:00', '17:00']);
    const calendar = await server.call('GET', `coach/calendar?${new URLSearchParams({ from: '2027-10-25T07:00:00.000Z', to: '2027-11-01T07:00:00.000Z' })}`, coach);
    expect([calendar.status, calendar.body.timezone, calendar.body.sessions.length, calendar.body.full_days.length]).toEqual([200, PHOENIX, 2, 1]);
    // The next row counts on the new clock: 9 AM in Phoenix on both sides of November 7.
    const look = await server.look({ client_id: client, session_type_id: kind, start_at: '2027-11-02T16:00:00.000Z', count: '2' }, coach);
    expect(look.body.dates.map((d) => d.start_at)).toEqual(['2027-11-02T16:00:00.000Z', '2027-11-09T16:00:00.000Z']);
  });

  it('statements: the same for one day, two weeks and each of twenty coaches; one is for the phone', async () => {
    jest.setSystemTime(new Date('2027-06-07T12:00:00.000Z'));
    const seen = new Set<string>();
    const count = async (work: () => Promise<unknown>) => {
      statements.length = 0;
      await work();
      await new Promise((r) => setTimeout(r, 20));
      return `${statements.length} with ${statements.filter((q) => q.includes('"NotificationPreferences"')).length} for the phone`;
    };
    for (let i = 0; i < 20; i++) {
      const coach = await coachOf();
      const client = await person('student', coach);
      if (i % 2) await phone.setTimeZone(coach, HALIFAX);
      for (const days of [1, 14]) seen.add(await count(() => slots(coach, client, new Date('2027-06-09T00:00:00.000Z'), days)));
      if (i === 19) {
        say(`calendar ${await count(() => server.call('GET', `coach/calendar?${new URLSearchParams({ from: '2027-06-07T07:00:00.000Z', to: '2027-06-14T07:00:00.000Z' })}`, coach))}`);
        say(`my-coaches ${await count(() => server.call('GET', 'my-coaches', client))}`);
        say(`options ${await count(() => server.call('GET', 'coach/booking-options', coach))}`);
        say(`notice to a client without a zone ${await count(() => resolveRecipientTimeZoneWithSource(prisma, client))}`);
        say(`PUT ${await count(() => phone.setTimeZone(client, HALIFAX))}`);
        say(`notice to a client with a zone ${await count(() => resolveRecipientTimeZoneWithSource(prisma, client))}`);
      }
    }
    say(`open times ${JSON.stringify([...seen])}`);
    expect(seen.size).toBe(1);
    expect([...seen][0]).toMatch(/with 1 for the phone$/);
  });

  it('for the record: the first zone against a list of a moment ago, and a midnight that is skipped', async () => {
    jest.setSystemTime(new Date('2027-03-22T12:00:00.000Z'));
    const coach = await coachOf();
    const from = new Date('2027-03-24T00:00:00.000Z');
    const zones = [(await slots(coach, coach, from, 1)).zone];
    await phone.setTimeZone(coach, HALIFAX);
    zones.push((await slots(coach, coach, from, 1)).zone);
    jest.setSystemTime(new Date('2027-03-22T12:01:01.000Z'));
    zones.push((await slots(coach, coach, from, 1)).zone);
    say(`list of a moment ago ${JSON.stringify(zones)}`);
    expect(zones[2]).toBe(HALIFAX);
    // Beirut skips midnight on Sunday, March 28: open on Sundays only, and on Saturdays only.
    for (const [name, day] of [['Sundays', 0], ['Saturdays', 6]] as const) {
      const lee = await coachOf('Asia/Beirut', [day]);
      const got = await slots(lee, lee, new Date('2027-03-26T12:00:00.000Z'), 4);
      say(`Beirut, open on ${name}: ${JSON.stringify([...new Set(got.slots.map((s) => inZone(s.start_at, 'Asia/Beirut').day))])}`);
    }
  });
});
