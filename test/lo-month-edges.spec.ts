import 'reflect-metadata';
import { SchedulingAccessService } from '../src/scheduling/scheduling-access.service';
import { SchedulingCoachCalendarService as Now } from '../src/scheduling/scheduling-coach-calendar.service';
import { SchedulingCoachCalendarService as NoMargin } from '../src/scheduling/lomut-ovedge.service';
import { SchedulingOpenSlotsService } from '../src/scheduling/scheduling-open-slots.service';
import type { ActorContext } from '../src/scheduling/scheduling.types';
import { SchedulingFakeDb, asPrisma } from './utils/scheduling-fake-db';

const COACH: ActorContext = { id: 'k', role: 'coach', email: null, coach_id: null };
const service = <T>(C: new (p: never, a: never, o: never) => T, db: SchedulingFakeDb): T => {
  const prisma = asPrisma(db);
  const access = new SchedulingAccessService(prisma);
  return new C(prisma as never, access as never, new SchedulingOpenSlotsService(prisma, access) as never);
};
function world(tz: string, days: string[]) {
  const db = new SchedulingFakeDb();
  db.addUser({ id: 'k', name: 'Kim', role: 'coach', timezone: tz });
  db.addUser({ id: 'own', name: 'Ana', role: 'student', coach_id: 'k' });
  for (const date of days) {
    const row = { coach_id: 'k', date, kind: 'holiday' as const, start_minute: null, end_minute: null, note: date };
    db.addOverride(row);
  }
  return db;
}
const dates = async (svc: { getMyMonth(a: ActorContext, q: object): Promise<{ days_off: { date: string }[] }> }, from: string, to: string) =>
  (await svc.getMyMonth(COACH, { from, to })).days_off.map((d) => d.date);

describe('LO edges: a grid that does not begin at the coach\'s midnight', () => {
  it.each<[string, string, string, string[], string[]]>([
    // A phone in Tokyo or London draws the grid of a coach whose zone is another one.
    ['America/Los_Angeles', '2027-01-01T02:00:00Z', '2027-02-01T02:00:00Z', ['2026-12-30', '2026-12-31', '2027-01-31', '2027-02-01'], ['2026-12-31', '2027-01-31']],
    ['Pacific/Kiritimati', '2027-01-31T15:00:00Z', '2027-02-28T15:00:00Z', ['2027-01-31', '2027-02-01', '2027-03-01', '2027-03-02'], ['2027-02-01', '2027-03-01']],
    ['Asia/Tokyo', '2026-12-28T08:00:00Z', '2027-02-01T08:00:00Z', ['2026-12-27', '2026-12-28', '2027-02-01', '2027-02-02'], ['2026-12-28', '2027-02-01']],
  ])('%s', async (tz, from, to, days, want) => {
    const db = world(tz, days);
    expect(await dates(service(Now, db), from, to)).toEqual(want);
  });
  it('without the day more on each side the read loses the first day (the undone part no test of the change holds)', async () => {
    const db = world('America/Los_Angeles', ['2026-12-31']);
    expect(await dates(service(NoMargin, db), '2027-01-01T02:00:00Z', '2027-02-01T02:00:00Z')).toEqual([]);
  });
  it('a coach who never saved a zone reads the same default in week and month', async () => {
    const db = world('America/Los_Angeles', ['2027-01-04']);
    db.users[0].coach_profile = null;
    const query = { from: '2027-01-04T08:00:00Z', to: '2027-01-11T08:00:00Z' };
    const [week, month] = [await service(Now, db).getMyCalendar(COACH, query), await service(Now, db).getMyMonth(COACH, query)];
    expect([month.timezone, month.from, month.to]).toEqual([week.timezone, week.from, week.to]);
    expect(month.days_off).toEqual([{ date: '2027-01-04', note: '2027-01-04' }]);
  });
  it('Cairo, the day before midnight is skipped: the month names the day, the week draws 23 of its 24 hours', async () => {
    const db = world('Africa/Cairo', ['2027-04-29']);
    const query = { from: '2027-04-28T22:00:00Z', to: '2027-04-29T22:00:00Z' };
    expect(await dates(service(Now, db), query.from, query.to)).toEqual(['2027-04-29']);
    const off = (await service(Now, db).getMyCalendar(COACH, query)).stretches.filter((s) => s.kind === 'time_off');
    expect(off.map((s) => [s.start_at, s.end_at])).toEqual([['2027-04-28T22:00:00.000Z', '2027-04-29T21:00:00.000Z']]);
  });
});
