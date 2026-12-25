// scratch, never committed: random calendars, the month beside its weeks and its days
import { AuditService } from '../src/audit/audit.service';
import { SchedulingService } from '../src/scheduling/scheduling.service';
import { localDayKey } from '../src/scheduling/slot-computer.service';
import type { ActorContext } from '../src/scheduling/scheduling.types';
import { fakeOf } from './ai-egress/ai-egress.fakes';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';

const MIN = 60_000;
const DAY = 1440 * MIN;
const ZONES = [
  'America/Los_Angeles', 'America/New_York', 'Asia/Kolkata', 'Australia/Lord_Howe',
  'Pacific/Auckland', 'UTC', 'America/Santiago', 'Africa/Cairo', 'Pacific/Kiritimati', 'Pacific/Pago_Pago',
];
function rng(seed: number) {
  let a = seed;
  return () => {
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
/** The first minute of a day in a zone. */
function midnight(date: string, tz: string): Date {
  let lo = Date.parse(`${date}T00:00:00Z`) / MIN - 16 * 60;
  let hi = lo + 32 * 60;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (localDayKey(new Date(mid * MIN), tz) >= date) hi = mid;
    else lo = mid + 1;
  }
  return new Date(lo * MIN);
}
const plusDays = (date: string, n: number) =>
  new Date(Date.parse(`${date}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const coach = (id: string, coach_id: string | null = null): ActorContext => ({ id, role: 'coach', email: null, coach_id });
const range = (from: Date, to: Date) => ({ from: from.toISOString(), to: to.toISOString() });

describe('attack: the month beside the weeks', () => {
  let sessionsSeen = 0;
  let daysSeen = 0;
  it.each(Array.from({ length: 80 }, (_, i) => i))('random calendar %i', async (seed) => {
    const r = rng(seed + 1);
    const pick = <T>(list: readonly T[]) => list[Math.floor(r() * list.length)];
    const tz = ZONES[seed % ZONES.length];
    const db = new SchedulingFakeDb();
    db.addUser({ id: 'c1', name: 'C1', role: 'coach', timezone: tz });
    db.addUser({ id: 'c2', name: 'C2', role: 'coach', timezone: tz });
    db.addUser({ id: 'mine', name: 'Mine', role: 'student', coach_id: 'c1' });
    db.addUser({ id: 'gone', name: 'Gone', role: 'student', coach_id: 'c2' });
    db.addUser({ id: 'lent', name: 'Lent', role: 'student', coach_id: 'c2' });
    db.addUser({ id: 'lapsedseat', name: 'Seat', role: 'student', coach_id: 'c3' });
    db.subAssignments.push({ sub_coach_id: 'c1', head_coach_id: 'c2', client_id: 'lent', unassigned_at: null });
    db.subAssignments.push({ sub_coach_id: 'c1', head_coach_id: 'c3', client_id: 'lapsedseat', unassigned_at: null });
    db.teamAssignments.push({ sub_coach_id: 'c1', head_coach_id: 'c2', archived_at: null });
    db.teamAssignments.push({ sub_coach_id: 'c1', head_coach_id: 'c3', archived_at: new Date() });
    db.addSessionType({ id: 'k', coach_id: 'c1', name: 'Kind', duration_minutes: 30 });
    for (const d of [0, 1, 2, 3, 4, 5, 6]) db.addWindow('c1', d, 0, 1440);
    const first = plusDays(`202${6 + (seed % 3)}-01-01`, Math.floor(r() * 365));
    const weeks = 4 + Math.floor(r() * 3);
    const [from, to] = [midnight(first, tz), midnight(plusDays(first, weeks * 7), tz)];
    const svc = new SchedulingService(asPrisma(db), fakeOf<AuditService>({}));
    // Days off first, on a calendar without sessions.
    for (let i = 0; i < 40; i++) {
      const kind = pick(['holiday', 'block', 'block', 'extra'] as const);
      const start = 60 * Math.floor(r() * 23);
      const [start_minute, end_minute] =
        kind === 'extra' ? [start, start + 60] : kind === 'holiday' ? [null, null]
          : pick([[null, null], [0, 1440], [start, start + 60], [0, 1439], [1, 1440]] as const);
      const row = {
        coach_id: pick(['c1', 'c1', 'c1', 'c2']),
        date: plusDays(first, -3 + Math.floor(r() * (weeks * 7 + 6))),
        kind, start_minute, end_minute,
        note: pick([null, '', 'a', 'B', 'Zoo', 'zoo']),
      };
      db.addOverride(row);
    }
    const { days_off } = await svc.getMyMonth(coach('c1'), range(from, to));
    expect(days_off.map((d) => d.date)).toEqual([...new Set(days_off.map((d) => d.date))].sort());
    for (let i = 0; i < weeks * 7; i++) {
      const date = plusDays(first, i);
      const day = days_off.find((d) => d.date === date);
      const { stretches } = await svc.getMyCalendar(coach('c1'), range(midnight(date, tz), midnight(plusDays(date, 1), tz)));
      expect([tz, date, !!day]).toEqual([tz, date, stretches.every((s) => s.kind === 'time_off')]);
      if (day) {
        expect(stretches.some((s) => s.note === day.note)).toBe(true);
        daysSeen += 1;
      }
    }
    for (let i = 0; i < 250; i++) {
      const start = new Date(+from - 2 * DAY + Math.floor(r() * ((+to - +from) / MIN + 4 * 1440)) * MIN);
      db.addSession({
        id: `s${i}`,
        coach_id: pick(['c1', 'c1', 'c1', 'c2']),
        client_id: pick(['mine', 'mine', 'gone', 'lent', 'lapsedseat', null]),
        session_type_id: pick(['k', null]),
        status: pick(['requested', 'requested', 'scheduled', 'pending_provider', 'completed', 'no_show', 'canceled', 'declined', 'expired']),
        request_expires_at: pick([null, new Date(Date.now() + DAY), new Date(Date.now() - DAY)]),
        start_at: start,
        end_at: new Date(+start + (15 + Math.floor(r() * 465)) * MIN),
      });
    }
    const month = await svc.getMyMonth(coach('c1'), range(from, to));
    const seen = new Map<string, unknown>();
    for (let w = 0; w < weeks; w++) {
      const week = await svc.getMyCalendar(coach('c1'), range(midnight(plusDays(first, w * 7), tz), midnight(plusDays(first, w * 7 + 7), tz)));
      for (const s of week.sessions) {
        seen.set(s.id, {
          id: s.id, client_id: s.client_id, client_name: s.client_name, start_at: s.start_at, end_at: s.end_at,
          status: s.status, name: s.session_type?.name ?? s.title, meeting_link_status: s.meeting_link_status, repeats: s.repeats,
        });
      }
    }
    sessionsSeen += seen.size;
    expect(month.sessions).toEqual([...seen.values()]);
  });
  it('is not empty', () => {
    process.stdout.write(`ATTACK sessions ${sessionsSeen} whole days off ${daysSeen}\n`);
    expect(sessionsSeen).toBeGreaterThan(2000);
    expect(daysSeen).toBeGreaterThan(200);
  });

  it('a sub-coach reads the own sessions, the head coach not those; nameless clients; an id in the query is not read', async () => {
    const db = new SchedulingFakeDb();
    db.addUser({ id: 'head', name: 'Head', role: 'coach' });
    db.addUser({ id: 'sub', name: 'Sub', role: 'coach', coach_id: 'head' });
    db.addUser({ id: 'a', name: '', role: 'student', coach_id: 'head' });
    db.subAssignments.push({ sub_coach_id: 'sub', head_coach_id: 'head', client_id: 'a', unassigned_at: null });
    db.teamAssignments.push({ sub_coach_id: 'sub', head_coach_id: 'head', archived_at: null });
    const at = new Date('2027-01-14T18:00:00Z');
    const base = { client_id: 'a', status: 'scheduled', start_at: at, end_at: new Date(+at + 30 * MIN) };
    db.addSession({ ...base, id: 'of-sub', coach_id: 'sub' });
    db.addSession({ ...base, id: 'of-head', coach_id: 'head' });
    const svc = new SchedulingService(asPrisma(db), fakeOf<AuditService>({}));
    const q = { from: '2027-01-01T08:00:00Z', to: '2027-02-01T08:00:00Z', coach_id: 'head' };
    const sub = await svc.getMyMonth(coach('sub', 'head'), q);
    expect(sub.sessions.map((s) => [s.id, s.client_name])).toEqual([['of-sub', '']]);
    const head = await svc.getMyMonth(coach('head'), q);
    expect(head.sessions.map((s) => s.id)).toEqual(['of-head']);
    db.teamAssignments[0].archived_at = new Date();
    expect((await svc.getMyMonth(coach('sub', 'head'), q)).sessions).toEqual([]);
  });
  it('two half days blocked: what the week says, and what the month says', async () => {
    const db = new SchedulingFakeDb();
    db.addUser({ id: 'c1', name: 'C1', role: 'coach' });
    for (const [a, b] of [[0, 720], [720, 1440]]) {
      db.addOverride({ coach_id: 'c1', date: '2027-01-14', kind: 'block', start_minute: a, end_minute: b });
    }
    const svc = new SchedulingService(asPrisma(db), fakeOf<AuditService>({}));
    const day = { from: '2027-01-14T08:00:00Z', to: '2027-01-15T08:00:00Z' };
    const week = await svc.getMyCalendar(coach('c1'), day);
    const month = await svc.getMyMonth(coach('c1'), day);
    process.stdout.write(`ATTACK halves week ${JSON.stringify(week.stretches)} month ${JSON.stringify(month.days_off)}\n`);
    expect(month.days_off).toEqual([]);
  });
});
