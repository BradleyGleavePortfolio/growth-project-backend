import 'reflect-metadata';
import type { AuditService } from '../src/audit/audit.service';
import { SchedulingAccessService } from '../src/scheduling/scheduling-access.service';
import { SchedulingCoachCalendarService as Now } from '../src/scheduling/scheduling-coach-calendar.service';
import { SchedulingCoachCalendarService as Main } from '../src/scheduling/lo-main-coach-calendar.service';
import { SchedulingOpenSlotsService } from '../src/scheduling/scheduling-open-slots.service';
import type { ActorContext } from '../src/scheduling/scheduling.types';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';

jest.setTimeout(240_000);
const MIN = 60_000;
const DAY = 1440 * MIN;
const NOW = new Date('2027-03-10T15:07:00.000Z');
const COACH: ActorContext = { id: 'k', role: 'coach', email: null, coach_id: null };
const STATUS = ['requested', 'scheduled', 'pending_provider', 'completed', 'no_show', 'canceled', 'declined', 'expired'];
void (null as unknown as AuditService);

let seed = 1;
const rnd = () => {
  seed = (seed * 1103515245 + 12345) % 2147483648;
  return seed / 2147483648;
};
const pick = <T>(xs: readonly T[]): T => xs[Math.floor(rnd() * xs.length)];
const int = (a: number, b: number) => a + Math.floor(rnd() * (b - a + 1));

/** The first instant of a local day, found by looking, so it holds where midnight does not exist. */
function dayKey(t: number, tz: string): string {
  return new Intl.DateTimeFormat('en-CA', { timeZone: tz, year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(t));
}
function startOf(date: string, tz: string): Date {
  let t = Date.parse(`${date}T00:00:00Z`) - 15 * 60 * MIN;
  while (dayKey(t, tz) < date) t += 15 * MIN;
  return new Date(t);
}
const plus = (date: string, days: number) => new Date(Date.parse(`${date}T00:00:00Z`) + days * DAY).toISOString().slice(0, 10);
const range = (from: Date, to: Date) => ({ from: from.toISOString(), to: to.toISOString() });

function world(tz: string) {
  const db = new SchedulingFakeDb();
  db.addUser({ id: 'k', name: 'Kim', role: 'coach', timezone: tz });
  db.addUser({ id: 'n', name: 'Noor', role: 'coach', timezone: tz });
  db.addUser({ id: 'own', name: 'Ana', role: 'student', coach_id: 'k' });
  db.addUser({ id: 'left', name: 'Bo', role: 'student', coach_id: 'n' });
  db.addUser({ id: 'given', name: 'Cy', role: 'student', coach_id: 'n' });
  db.addUser({ id: 'was-given', name: 'Di', role: 'student', coach_id: 'n' });
  db.addUser({ id: 'nameless', name: '', role: 'student', coach_id: 'k' });
  db.addUser({ id: 'now-coach', name: 'Ed', role: 'coach', coach_id: 'k' });
  db.subAssignments.push({ sub_coach_id: 'k', head_coach_id: 'n', client_id: 'given', unassigned_at: null });
  db.subAssignments.push({ sub_coach_id: 'k', head_coach_id: 'n', client_id: 'was-given', unassigned_at: new Date(0) });
  db.teamAssignments.push({ sub_coach_id: 'k', head_coach_id: 'n', archived_at: null });
  db.addSessionType({ id: 'call', coach_id: 'k', name: 'Call', duration_minutes: 30 });
  db.addSessionType({ id: 'old', coach_id: 'k', name: 'Old kind', duration_minutes: 30, archived_at: new Date(0) });
  for (const d of [1, 2, 3, 4, 5]) db.addWindow('k', d, 540, 1020);
  return db;
}
const service = <T>(C: new (p: never, a: never, o: never) => T, db: SchedulingFakeDb): T => {
  const prisma = asPrisma(db);
  const access = new SchedulingAccessService(prisma);
  return new C(prisma as never, access as never, new SchedulingOpenSlotsService(prisma, access) as never);
};
function fill(db: SchedulingFakeDb, from: Date, to: Date, count: number) {
  const edges = [from.getTime(), to.getTime(), from.getTime() + 7 * DAY, from.getTime() + 14 * DAY];
  for (let i = 0; i < count; i++) {
    const minutes = pick([15, 30, 45, 60, 90, 480]);
    const at = rnd() < 0.3
      ? pick(edges) + pick([-minutes, -minutes + 1, -1, 0, 1, -Math.floor(minutes / 2)]) * MIN
      : from.getTime() - 2 * DAY + int(0, (to.getTime() - from.getTime() + 4 * DAY) / (5 * MIN)) * 5 * MIN;
    db.addSession({
      id: `s${String(i).padStart(4, '0')}`,
      coach_id: rnd() < 0.08 ? 'n' : 'k',
      client_id: pick(['own', 'own', 'own', 'left', 'given', 'was-given', 'nameless', 'now-coach', null]),
      session_type_id: pick(['call', 'old', null]),
      title: pick(['Session', 'Walk', '']),
      status: pick(STATUS),
      start_at: new Date(at),
      end_at: new Date(at + minutes * MIN),
      request_expires_at: pick([null, NOW, new Date(+NOW - 1), new Date(+NOW + 1), new Date(+NOW + DAY)]),
      video_url: pick([null, '', ' https://example.com/a ', 'http://example.com/a', 'tel:+15550100']),
      series_id: pick([null, null, 'row']),
      coach_notes_md: 'SECRET', client_recap_md: 'SECRET', end_reason: 'SECRET', provider_idempotency_key: 'SECRET',
    });
  }
}
const GRIDS: Array<[string, string, number]> = [
  // The weeks of Mar 14 and Nov 7 2027 (and the changes of other zones), Monday grids of 4 to 6 weeks.
  ['America/New_York', '2027-03-01', 5], ['America/Los_Angeles', '2027-03-01', 6], ['Europe/London', '2027-03-01', 6],
  ['America/New_York', '2027-11-01', 5], ['America/Los_Angeles', '2027-10-04', 6], ['Europe/London', '2027-10-04', 6],
  ['America/Havana', '2027-03-01', 6], ['America/Havana', '2027-10-25', 6], ['Africa/Cairo', '2027-04-26', 5],
  ['America/Santiago', '2027-08-30', 5], ['Australia/Lord_Howe', '2027-03-29', 5], ['Pacific/Chatham', '2027-09-27', 5],
  ['Pacific/Kiritimati', '2027-02-01', 4], ['Pacific/Pago_Pago', '2027-05-31', 5], ['Asia/Kolkata', '2027-08-30', 5],
];

beforeEach(() => void jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] }));
afterEach(() => void jest.useRealTimers());

describe('LO attack: the month against its weeks', () => {
  it.each(GRIDS)('%s from %s, %i weeks: the same sessions, field for field, and the same whole days off', async (tz, monday, weeks) => {
    let compared = 0;
    let offs = 0;
    for (let round = 0; round < 12; round++) {
      seed = 1000 * round + monday.length + tz.length * 7 + weeks;
      const db = world(tz);
      const from = startOf(monday, tz);
      const to = startOf(plus(monday, weeks * 7), tz);
      fill(db, from, to, 220);
      const svc = service(Now, db);
      const month = await svc.getMyMonth(COACH, range(from, to));
      const seen = new Map<string, unknown>();
      for (let w = 0; w < weeks; w++) {
        const a = startOf(plus(monday, w * 7), tz);
        const b = startOf(plus(monday, w * 7 + 7), tz);
        for (const s of (await svc.getMyCalendar(COACH, range(a, b))).sessions) {
          seen.set(s.id, {
            id: s.id, client_id: s.client_id, client_name: s.client_name, start_at: s.start_at, end_at: s.end_at,
            status: s.status, name: s.session_type?.name ?? s.title, meeting_link_status: s.meeting_link_status, repeats: s.repeats,
          });
        }
      }
      expect(month.sessions).toEqual([...seen.values()]);
      expect(month.sessions.map((s) => Object.keys(s).join())).toEqual(month.sessions.map(() => 'id,client_id,client_name,start_at,end_at,status,name,meeting_link_status,repeats'));
      expect(JSON.stringify(month)).not.toMatch(/SECRET|example\.com|5550100|"row"/);
      compared += month.sessions.length;

      // Days off, without sessions so that every minute of a day is a stretch.
      const days = world(tz);
      for (let d = -2; d < weeks * 7 + 2; d++) {
        const date = plus(monday, d);
        const put = (kind: 'holiday' | 'block' | 'extra', s: number | null, e: number | null) => {
          const row = { coach_id: rnd() < 0.05 ? 'n' : 'k', date, kind, start_minute: s, end_minute: e, note: pick([null, '', 'b', 'a', 'B']) };
          days.addOverride(row);
        };
        const r = rnd();
        if (r < 0.2) put('holiday', null, null);
        if (r < 0.05) put('holiday', null, null);
        if (r > 0.15 && r < 0.25) put('block', 0, 1440);
        if (r > 0.22 && r < 0.4) put('block', 540, 720);
        if (rnd() < 0.12) put('extra', 600, 660);
      }
      const answer = await service(Now, days).getMyMonth(COACH, range(from, to));
      const want: unknown[] = [];
      for (let d = 0; d < weeks * 7; d++) {
        const date = plus(monday, d);
        const { stretches } = await service(Now, days).getMyCalendar(COACH, range(startOf(date, tz), startOf(plus(date, 1), tz)));
        if (!stretches.every((s) => s.kind === 'time_off')) continue;
        // One note over the day, or the first piece's note where a part has a note of its own.
        const whole = answer.days_off.find((o) => o.date === date);
        want.push({ date, note: stretches.some((s) => s.note === (whole?.note ?? null)) ? whole?.note ?? null : stretches.map((s) => s.note) });
      }
      expect(answer.days_off).toEqual(want);
      offs += want.length;
    }
    expect(compared).toBeGreaterThan(300);
    expect(offs).toBeGreaterThan(30);
  });
});

describe('LO attack: the week as on main', () => {
  it('60 random weeks: the same bytes and the same reads as main; the same refusals', async () => {
    for (let round = 0; round < 60; round++) {
      seed = 77 + round;
      const [tz, monday] = pick(GRIDS);
      const build = () => {
        seed = 5000 + round;
        const db = world(tz);
        fill(db, startOf(monday, tz), startOf(plus(monday, 7), tz), 120);
        db.addOverride({ coach_id: 'k', date: plus(monday, 2), kind: 'holiday', start_minute: null, end_minute: null });
        const reads: string[] = [];
        for (const [table, t] of Object.entries(db)) {
          for (const [name, read] of Object.entries((t as object) ?? {})) {
            if (!name.startsWith('find') || typeof read !== 'function') continue;
            Object.assign(t as object, { [name]: (args: unknown) => (reads.push(`${table}.${name} ${JSON.stringify(args)}`), read(args)) });
          }
        }
        return { db, reads };
      };
      const [a, b] = [build(), build()];
      const query = range(startOf(monday, tz), startOf(plus(monday, pick([1, 7, 8])), tz));
      const one = await service(Main, a.db).getMyCalendar(COACH, query).catch((e: Error) => ({ e: JSON.stringify(e) }));
      const two = await service(Now, b.db).getMyCalendar(COACH, query).catch((e: Error) => ({ e: JSON.stringify(e) }));
      expect(JSON.stringify(two)).toBe(JSON.stringify(one));
      expect(b.reads.sort()).toEqual(a.reads.sort());
    }
    const db = world('America/New_York');
    for (const [actor, query] of [
      [COACH, { from: 'x', to: 'y' }], [COACH, {}], [COACH, { from: '2027-01-01T00:00:00Z', to: '2027-01-09T00:00:00.001Z' }],
      [COACH, { from: '2027-01-01T00:00:00Z', to: '2027-01-09T00:00:00Z' }],
      [{ ...COACH, role: 'student' }, {}], [{ ...COACH, role: 'owner' }, {}], [{ ...COACH, id: 'own' }, { from: '2027-01-01T00:00:00Z', to: '2027-01-02T00:00:00Z' }],
    ] as Array<[ActorContext, object]>) {
      const say = (e: { getStatus(): number; getResponse(): unknown }) => ({ status: e.getStatus(), body: e.getResponse() });
      const one = await service(Main, db).getMyCalendar(actor, query).catch(say);
      expect(await service(Now, db).getMyCalendar(actor, query).catch(say)).toEqual(one);
    }
    for (let i = 0; i < 1001; i++) db.addSession({ id: `x${i}`, coach_id: 'k', client_id: 'own', status: 'completed', start_at: new Date('2027-01-05T10:00:00Z'), end_at: new Date('2027-01-05T10:30:00Z') });
    await expect(service(Now, db).getMyCalendar(COACH, { from: '2027-01-01T00:00:00Z', to: '2027-01-09T00:00:00Z' })).rejects.toThrow('Ask for at most 8 days at a time.');
  });
});

describe('LO attack: the range', () => {
  const ask = async (from: unknown, to: unknown) => {
    try {
      const m = await service(Now, world('America/New_York')).getMyMonth(COACH, { from, to });
      return [200, m.from, m.to];
    } catch (e) {
      const err = e as { getStatus?(): number; message: string };
      return [err.getStatus?.() ?? 500, err.message];
    }
  };
  const SIX = 'Ask for at most six weeks at a time.';
  const UNREAD = 'Those days could not be read. Reload Calendar.';
  it.each<[string, unknown, unknown, unknown[]]>([
    ['42 days', '2027-01-01T00:00:00Z', '2027-02-12T00:00:00Z', [200, '2027-01-01T00:00:00.000Z', '2027-02-12T00:00:00.000Z']],
    ['42 days and an hour', '2027-01-01T00:00:00Z', '2027-02-12T01:00:00Z', [200, '2027-01-01T00:00:00.000Z', '2027-02-12T01:00:00.000Z']],
    ['a thousandth more', '2027-01-01T00:00:00Z', '2027-02-12T01:00:00.001Z', [400, SIX]],
    ['43 days', '2027-01-01T00:00:00Z', '2027-02-13T00:00:00Z', [400, SIX]],
    ['a year', '2027-01-01T00:00:00Z', '2028-01-01T00:00:00Z', [400, SIX]],
    ['from after to', '2027-02-01T00:00:00Z', '2027-01-01T00:00:00Z', [400, UNREAD]],
    ['the same moment', '2027-02-01T00:00:00Z', '2027-02-01T00:00:00Z', [400, UNREAD]],
    ['no offset', '2027-01-01T00:00:00', '2027-02-01T00:00:00', [400, UNREAD]],
    ['twice from', ['2027-01-01T00:00:00Z', '2027-01-02T00:00:00Z'], '2027-02-01T00:00:00Z', [400, UNREAD]],
    ['an object', { gte: '2027-01-01T00:00:00Z' }, '2027-02-01T00:00:00Z', [400, UNREAD]],
    ['with offsets', '2027-01-01T00:00:00-05:00', '2027-02-01T00:00:00-05:00', [200, '2027-01-01T05:00:00.000Z', '2027-02-01T05:00:00.000Z']],
    ['one minute', '2027-01-01T00:00:00Z', '2027-01-01T00:01:00Z', [200, '2027-01-01T00:00:00.000Z', '2027-01-01T00:01:00.000Z']],
  ])('%s', async (_n, from, to, want) => expect(await ask(from, to)).toEqual(want));
});
