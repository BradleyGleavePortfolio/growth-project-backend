// LS lens, #1424 joined with #1398: what a coach books every week stands in the month. Throwaway, never merge.
import { SchedulingAccessService } from '../src/scheduling/scheduling-access.service';
import { SchedulingCoachCalendarService } from '../src/scheduling/scheduling-coach-calendar.service';
import { SchedulingOpenSlotsService } from '../src/scheduling/scheduling-open-slots.service';
import { iso, nine, samAndClients } from './utils/coach-booking-world';
import { asPrisma } from './utils/scheduling-fake-db';

it('a row of twelve booked in one press: five of them in January, each repeats, and the day off beside', async () => {
  const world = await samAndClients();
  try {
    world.dayOff('2027-01-18');
    const { dates } = (await world.look({ count: '12' })).body;
    const starts = dates.flatMap((d) => (d.skipped ? [] : [d.start_at]));
    expect((await world.book({ starts })).status).toBe(201);
    world.add('alone', nine(1));
    const prisma = asPrisma(world.db);
    const access = new SchedulingAccessService(prisma);
    const calendar = new SchedulingCoachCalendarService(
      prisma,
      access,
      new SchedulingOpenSlotsService(prisma, access),
    );
    const sam = { id: 'sam', role: 'coach' as const, email: null, coach_id: null };
    const from = '2026-12-28T08:00:00.000Z';
    const month = await calendar.getMyMonth(sam, { from, to: '2027-02-01T08:00:00.000Z' });
    const want = starts.filter((s) => s < '2027-02-01T08:00:00.000Z');
    expect(want).toHaveLength(3);
    expect(month.sessions.map((s) => [iso(s.start_at), s.client_name, s.name, s.repeats])).toEqual([
      [want[0], 'Jordan', 'Strength', true],
      [iso(nine(1)), 'Ana', 'Strength', false],
      ...want.slice(1).map((s) => [s, 'Jordan', 'Strength', true]),
    ]);
    expect(month.days_off).toEqual([{ date: '2027-01-18', note: null }]);
  } finally {
    await world.close();
  }
});
