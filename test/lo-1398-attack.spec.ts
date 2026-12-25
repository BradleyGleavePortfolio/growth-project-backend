import { randomUUID } from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import { BookingEmitter } from '../src/notifications/emitters/booking.emitter';
import type { NotificationsService } from '../src/notifications/notifications.service';
import { SessionReminderJob } from '../src/scheduling/jobs/reminder.job';
import { fakeOf } from './ai-egress/ai-egress.fakes';
import { QUEUED, recordPush, type RecordedPush, type SendPushInput } from './utils/booking-push-fake';
import { PRESS, iso, nine, plus, samAndClients } from './utils/coach-booking-world';
import { asPrisma } from './utils/scheduling-fake-db';

type Row = Record<string, unknown>;
interface Case { zone: string; first: number[]; rows: string[]; local: string[]; gap: boolean[] }
const CASES: Case[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'utils/lo-cal.json'), 'utf8'));

let world: Awaited<ReturnType<typeof samAndClients>>;
beforeEach(async () => {
  world = await samAndClients();
});
afterEach(() => world.close());
const zone = (tz: string) => void Object.assign(world.user('sam').coach_profile ?? {}, { timezone: tz });
const jordans = () =>
  world.db.sessions
    .filter((s) => s.client_id === 'jordan')
    .sort((a, b) => (a.start_at as Date).getTime() - (b.start_at as Date).getTime());

describe('A. twelve weekly dates against a calendar made outside the code', () => {
  it.each(CASES.map((c) => [`${c.zone} from ${c.local[0]} ${c.first[0]}`, c] as const))('%s', async (_n, c) => {
    if (c.first[1] === 11) jest.setSystemTime(new Date('2027-10-01T18:00:00.000Z'));
    zone(c.zone);
    const seen = await world.look({ start_at: c.rows[0], count: '12' });
    expect(seen.status).toBe(200);
    expect(seen.body.dates.map((d) => d.start_at)).toEqual(c.rows);
    expect(seen.body.dates.every((d) => Date.parse(d.end_at) - Date.parse(d.start_at) === 3_600_000)).toBe(true);
    const starts = seen.body.dates.filter((d) => !d.skipped).map((d) => d.start_at);
    const pressed = await world.book({ starts });
    expect([pressed.status, pressed.body.count, pressed.body.last_start_at]).toEqual([201, 12, c.rows[11]]);
    expect(jordans().map((s) => iso(s.start_at as Date))).toEqual(c.rows);
    expect(new Set(jordans().map((s) => s.series_id))).toEqual(new Set([PRESS]));
  });

  it('a whole year of Mondays at 9:00, every one 9:00 on the wall', async () => {
    const seen = await world.look({ count: '52' });
    const wall = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Los_Angeles', weekday: 'short', hour: '2-digit', minute: '2-digit', hour12: false });
    expect(new Set(seen.body.dates.map((d) => wall.format(new Date(d.start_at))))).toEqual(new Set(['Mon 09:00']));
    expect(seen.body.dates).toHaveLength(52);
    const pressed = await world.book({ starts: seen.body.dates.map((d) => d.start_at) });
    expect([pressed.status, pressed.body.count]).toEqual([201, 52]);
  });
});

describe('B. random calendars: what the look keeps, the press takes, and each state is true', () => {
  const rand = (() => {
    let s = 20261225;
    return () => {
      s = (s * 1103515245 + 12345) % 2147483648;
      return s / 2147483648;
    };
  })();
  const pick = <T,>(list: readonly T[]): T => list[Math.floor(rand() * list.length)];
  const ZONES = ['America/Los_Angeles', 'America/New_York', 'America/Phoenix', 'Pacific/Honolulu', 'America/Anchorage'];
  const localOf = (tz: string) => {
    const f = new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
    return (d: Date) => {
      const p = Object.fromEntries(f.formatToParts(d).map((x) => [x.type, x.value]));
      return { date: `${p.year}-${p.month}-${p.day}`, minute: Number(p.hour) * 60 + Number(p.minute) };
    };
  };
  it.each(Array.from({ length: 300 }, (_, i) => i))('world %i', async () => {
    const tz = pick(ZONES);
    zone(tz);
    const local = localOf(tz);
    world.db.availability.length = 0;
    const windows: Array<[number, number, number]> = [];
    for (const day of [0, 1, 2, 3, 4, 5, 6]) {
      if (rand() < 0.75) {
        const a = Math.floor(rand() * 40) * 15;
        const b = Math.min(1440, a + 240 + Math.floor(rand() * 50) * 15);
        windows.push([day, a, b]);
        world.db.addWindow('sam', day, a, b);
      }
    }
    const type = pick(['strength', 'mobility']);
    const length = type === 'strength' ? 60 : 30;
    // Any quarter of an hour, more often around the two nights when the clocks change.
    const near = rand() < 0.4 ? pick([Date.UTC(2027, 1, 14), Date.UTC(2027, 9, 10), Date.UTC(2027, 2, 7), Date.UTC(2027, 9, 31)]) : Date.UTC(2027, 0, 3 + Math.floor(rand() * 200));
    const first = new Date(near + Math.floor(rand() * 96) * 15 * 60_000);
    const count = 1 + Math.floor(rand() * 20);
    const busy: Array<[Date, Date]> = [];
    const offs: Array<[string, number, number]> = [];
    for (let i = 0; i < 12; i++) {
      const about = new Date(first.getTime() + Math.floor(rand() * 20) * 7 * 86_400_000 + Math.floor(rand() * 9 - 4) * 15 * 60_000);
      if (rand() < 0.5) {
        const end = plus(about, pick([15, 30, 60]));
        if (busy.some(([a, b]) => a < end && b > about)) continue;
        const status = pick(['scheduled', 'pending_provider', 'canceled', 'declined']);
        world.add(`s-${i}`, about, { end_at: end, status });
        if (status === 'scheduled' || status === 'pending_provider') busy.push([about, end]);
      } else {
        const { date, minute } = local(about);
        if (rand() < 0.5) {
          world.dayOff(date);
          offs.push([date, 0, 1440]);
        } else {
          const from = Math.max(0, minute - 30);
          const to = Math.min(1440, from + pick([15, 30, 45, 60]));
          world.db.addOverride({ coach_id: 'sam', date, kind: 'block', start_minute: from, end_minute: to });
          offs.push([date, from, to]);
        }
      }
    }
    const seen = await world.look({ session_type_id: type, start_at: iso(first), count: String(count) });
    expect(seen.status).toBe(200);
    const wall = local(first).minute;
    let kept = 0;
    seen.body.dates.forEach((d, week) => {
      const from = new Date(d.start_at);
      const to = plus(from, length);
      const minutes = Array.from({ length }, (_, m) => local(plus(from, m)));
      const taken = busy.some(([a, b]) => a < to && b > from);
      const off = minutes.some((p) => offs.some(([date, a, b]) => p.date === date && p.minute >= a && p.minute < b));
      const day = (p: { date: string }) => new Date(`${p.date}T12:00:00Z`).getUTCDay();
      const inside = minutes.every((p) => windows.some(([w, a, b]) => w === day(p) && p.minute >= a && p.minute < b));
      const state = taken ? 'taken' : off ? 'time_off' : inside ? 'open' : 'outside_hours';
      expect([d.start_at, d.state, d.skipped]).toEqual([d.start_at, state, taken || (off && week > 0)]);
      const shown = local(from);
      const days = (Date.parse(shown.date) - Date.parse(local(first).date)) / 86_400_000;
      expect(days).toBe(week * 7);
      if (shown.minute !== wall) expect([shown.date, shown.minute - wall]).toEqual(['2027-03-14', 60]);
      if (!d.skipped) kept += 1;
    });
    // The list may only be short because the next week lies past 365 days from now.
    const lastDay = Date.parse(seen.body.dates[seen.body.dates.length - 1].start_at);
    const short = lastDay + 7 * 86_400_000 + 3_600_000 > Date.parse('2028-01-01T18:00:00.000Z');
    expect([kept, short || kept === count]).toEqual([kept, true]);
    if (kept === 0) return;
    const starts = seen.body.dates.filter((d) => !d.skipped).map((d) => d.start_at);
    const pressed = await world.book({ session_type_id: type, starts });
    expect([pressed.status, pressed.body.code, pressed.body.count]).toEqual([201, undefined, kept]);
    expect(jordans().map((s) => iso(s.start_at as Date))).toEqual(starts);
    expect(world.inbox).toHaveLength(1);
  });
});

describe('C. the one line, and the day in it', () => {
  it('a client whose zone does not change its clocks: the day of each session beside the day that is told', async () => {
    world.db.suppliedZones.set('jordan', 'America/Phoenix');
    const seen = await world.look({ start_at: '2027-02-02T07:30:00.000Z', count: '12' });
    await world.book({ starts: seen.body.dates.map((d) => d.start_at) });
    const day = new Intl.DateTimeFormat('en-US', { timeZone: 'America/Phoenix', weekday: 'long', hour: 'numeric', minute: '2-digit' });
    process.stdout.write(`C-WEEKDAY ${JSON.stringify([world.inbox[0].body, jordans().map((s) => day.format(s.start_at as Date))])}\n`);
    expect(world.inbox).toHaveLength(1);
  });
  it('the same weekday for clients in the four zones and for a coach at 6:00 AM to 10:00 PM', async () => {
    const out: string[] = [];
    for (const [tz, start] of [['America/New_York', '2027-02-02T05:00:00.000Z'], ['America/Phoenix', '2027-02-01T14:00:00.000Z'], ['Pacific/Honolulu', '2027-02-01T14:00:00.000Z']]) {
      world.db.suppliedZones.set('jordan', tz);
      const id = randomUUID();
      const seen = await world.look({ start_at: start, count: '12' });
      await world.book({ id, starts: seen.body.dates.filter((d) => !d.skipped).map((d) => d.start_at) });
      const day = new Intl.DateTimeFormat('en-US', { timeZone: tz, weekday: 'long' });
      out.push(`${tz} ${start}: ${world.inbox[world.inbox.length - 1].body} | ${jordans().filter((s) => s.series_id === id).map((s) => day.format(s.start_at as Date)).join(' ')}`);
    }
    process.stdout.write(`C-MORE ${JSON.stringify(out)}\n`);
  });
  it('two rows for the same client within a minute: two lines', async () => {
    await world.book({ starts: [0, 7, 14].map((d) => iso(nine(d))) });
    await world.book({ id: randomUUID(), starts: [2, 9, 16].map((d) => iso(nine(d))) });
    process.stdout.write(`C-TWO ${JSON.stringify([world.inbox.map((n) => [n.payload?.title, n.body]), world.pushes])}\n`);
    expect([world.inbox.length, world.pushes.length]).toEqual([2, 2]);
  });
  it('one alone, one with dates left out', async () => {
    world.dayOff('2027-01-18');
    const seen = await world.look({ count: '3' });
    await world.book({ starts: seen.body.dates.filter((d) => !d.skipped).map((d) => d.start_at) });
    await world.book({ id: randomUUID(), starts: [iso(nine(1))] });
    process.stdout.write(`C-SOME ${JSON.stringify(world.inbox.map((n) => [n.user_id, n.payload?.title, n.body]))}\n`);
    expect(world.inbox.every((n) => n.user_id === 'jordan')).toBe(true);
  });
});

describe('D. after the press', () => {
  it('a session of the row is cancelled and one is moved: the same press again changes nothing', async () => {
    const starts = [0, 7, 14, 21].map((d) => iso(nine(d)));
    await world.book({ starts });
    const row = jordans();
    const cancel = await world.post(`sessions/${row[1].id}/cancel`, {}, 'sam');
    const move = await world.post(`sessions/${row[2].id}/reschedule`, { start_at: iso(plus(nine(15), 0)), end_at: iso(plus(nine(15), 60)) }, 'sam');
    const before = JSON.stringify([world.db.sessions, world.inbox]);
    const again = await world.book({ starts });
    process.stdout.write(`D-AGAIN ${JSON.stringify([cancel.status, move.status, again.status, again.body.count, again.body.last_start_at])}\n`);
    expect(JSON.stringify([world.db.sessions, world.inbox])).toBe(before);
    expect(jordans().map((s) => [s.status, iso(s.start_at as Date)])).toEqual([
      ['scheduled', starts[0]], ['canceled', starts[1]], ['scheduled', iso(nine(15))], ['scheduled', starts[3]],
    ]);
  });
  it('the client cancels one and moves nothing else; the freed Monday can be booked again by the coach', async () => {
    const starts = [0, 7, 14].map((d) => iso(nine(d)));
    await world.book({ starts });
    const row = jordans();
    const cancel = await world.post(`sessions/${row[1].id}/cancel`, {}, 'jordan');
    const again = await world.book({ id: randomUUID(), starts: [starts[1]] });
    expect([cancel.status, again.status]).toEqual([200, 201]);
    expect(jordans().filter((s) => s.status === 'scheduled')).toHaveLength(3);
  });
  it('a client who asked to be deleted, and one who is deleted', async () => {
    const out: unknown[] = [];
    Object.assign(world.user('jordan'), { deletion_scheduled_at: new Date() });
    out.push((await world.book()).status);
    Object.assign(world.user('ana'), { deleted_at: new Date() });
    out.push((await world.book({ id: randomUUID(), client_id: 'ana', starts: [iso(nine(1))] })).status);
    process.stdout.write(`D-DELETED ${JSON.stringify(out)}\n`);
  });
  it('reminds both sides of each of the twelve, a day before and an hour before, once', async () => {
    const seen = await world.look({ start_at: iso(nine(35)), count: '12' });
    await world.book({ starts: seen.body.dates.map((d) => d.start_at) });
    const rows: Row[] = [];
    const pushes: RecordedPush[] = [];
    const notes = fakeOf<NotificationsService>({
      createNotification: async (row: Row) => (rows.push(row), { id: `r-${rows.length}` }),
      getPreferences: async (user_id: string) => ({ user_id, booking_push: true, muted: false }),
      sendPush: async (push: SendPushInput) => (recordPush(pushes, push), QUEUED),
    } as never);
    const job = new SessionReminderJob(asPrisma(world.db), new BookingEmitter(notes, asPrisma(world.db)));
    const was = process.env.BOOKING_REMINDERS_ENABLED;
    process.env.BOOKING_REMINDERS_ENABLED = 'on';
    try {
      for (const s of jordans()) {
        const start = s.start_at as Date;
        for (const m of [1440, 1425]) {
          jest.setSystemTime(plus(start, -m));
          await job.runTwentyFourHourReminderSweep();
        }
        for (const m of [60, 55]) {
          jest.setSystemTime(plus(start, -m));
          await job.runOneHourReminderSweep();
        }
      }
    } finally {
      process.env.BOOKING_REMINDERS_ENABLED = was;
    }
    const per = new Map<string, number>();
    for (const r of rows) per.set(`${r.user_id} ${r.kind}`, (per.get(`${r.user_id} ${r.kind}`) ?? 0) + 1);
    process.stdout.write(`D-REMIND ${JSON.stringify([[...per], rows.length, pushes.length, rows.slice(0, 4).map((r) => r.body), rows.slice(-4).map((r) => r.body)])}\n`);
    expect([...per.values()]).toEqual([12, 12, 12, 12]);
  });
});

describe('E. what the press must not take', () => {
  it.each([
    ['a start in another shape', { starts: ['2027-01-04T17:00:00.000+00:00'] }],
    ['a small offset', { starts: ['2027-01-04T09:00:00-08:00'] }],
  ])('%s is read as the same moment', async (_n, more) => {
    const res = await world.book(more);
    expect([res.status, res.body.last_start_at]).toEqual([201, iso(nine(0))]);
  });
  it('two clients at the same hour in two presses: the second is told which one', async () => {
    await world.book({ starts: [0, 7, 14].map((d) => iso(nine(d))) });
    const res = await world.book({ id: randomUUID(), client_id: 'ana', starts: [-3 + 3, 7, 14, 21].map((d) => iso(plus(nine(d), 30))) });
    expect([res.status, res.body.code, res.body.starts]).toEqual([409, 'SLOT_TAKEN', [0, 7, 14].map((d) => iso(plus(nine(d), 30)))]);
    expect(world.db.sessions.filter((s) => s.client_id === 'ana')).toHaveLength(0);
  });
});
