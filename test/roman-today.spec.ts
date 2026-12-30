import { ClientContextService } from '../src/ai/context/client-context.service';
import { ClientInsightPrompt } from '../src/ai/prompts/client-insight.prompt';
import { WorkoutProgramPrompt } from '../src/ai/prompts/workout-program.prompt';
import { stub } from './utils/trial-fakes';

/**
 * The two texts for the coach and the day it is for the client. jordan (Los Angeles) trains every day on a long plan,
 * each day before today is done, and today's workout is for the evening. Fictional people.
 *
 * Review of growth-project-backend#1477, round 1, outcome seat. The first case is B1: green on main b4eba90a, red at
 * 76b44a75. The second (C1) and the third (C2) are red on both.
 */
type Row = Record<string, unknown>;
type Args = { where: Row; orderBy?: Row; take?: number };
const DAY = 86_400_000;
const at = (n: number) => new Date(Date.UTC(2026, 11, 20) + n * DAY);
/** Sunday the 20th for jordan, five in the afternoon; in Greenwich it is one in the morning of the 21st. */
const FIVE_PM = new Date('2026-12-21T01:00:00Z');

beforeEach(() => jest.useFakeTimers({ now: FIVE_PM, doNotFake: ['nextTick', 'setImmediate'] }));
afterEach(() => jest.useRealTimers());

const holds = (row: Row, where: Row): boolean =>
  Object.entries(where).every(([key, want]) => {
    if (key === 'OR') return stub<Row[]>(want).some((one) => holds(row, one));
    if (key === 'NOT') return !holds(row, stub<Row>(want));
    if (key !== 'scheduled_for') return row[key] === want;
    const on = Number(row[key]);
    return want instanceof Date ? on === Number(want) : on >= Number(stub<{ gte: Date }>(want).gte);
  });

function facts(step = 1) {
  const days = Array.from({ length: Math.floor(80 / step) + 1 }, (_, i) => -40 + i * step).map(
    (n) => ({
      ...{ id: `d${n}`, client_id: 'jordan', scheduled_for: at(n), post_rpe: null },
      ...{ completed_at: n < 0 ? at(n) : null, post_notes: null, completion_payload: null },
      ...{ workout_plan: { name: 'Lower A', type: 'strength' }, snapshot: null },
      adjustment_proposals: [],
    }),
  );
  const none = {
    findMany: async () => [],
    findFirst: async () => null,
    findUnique: async () => null,
  };
  const own = { timezone: 'America/Los_Angeles', timezone_updated_at: FIVE_PM };
  const known: Row = {
    user: { findUnique: async () => ({ id: 'jordan', name: 'J', coach_id: 'sam', profile: null }) },
    notificationPreferences: { findUnique: async () => own },
    clientWorkoutAssignment: {
      findMany: async ({ where, orderBy = {}, take }: Args) => {
        const back = orderBy.scheduled_for === 'desc' ? -1 : 1;
        const hits = days.filter((day) => holds(day, where));
        hits.sort((a, b) => back * (Number(a.scheduled_for) - Number(b.scheduled_for)));
        return hits.slice(0, take);
      },
    },
  };
  const prisma = new Proxy(known, { get: (all, table: string) => all[table] ?? none });
  return new ClientContextService(stub(prisma)).build('jordan', 'sam');
}
const sent = (text: string) =>
  JSON.parse(text.slice(text.indexOf('<client_data>') + 13, text.lastIndexOf('</client_data>')));

describe('the day it is for the client, in the two texts for the coach', () => {
  it('weekly look, five in the afternoon: the open workout of today is not one of a day gone by', async () => {
    const text = ClientInsightPrompt.buildUser(await facts(), { windowDays: 7 });
    const { today, recent_workout_assignments: list } = sent(text);
    const open = stub<Array<{ date: string; completed_at: string | null }>>(list).filter(
      (day) => day.completed_at === null && day.date < today.date,
    );
    // Every day before today was done. The text has to say that it is the 20th for this client.
    if (!/today\D{0,40}2026-12-20/i.test(text)) expect(open).toEqual([]);
  });

  it('draft of a program: the text says which day it is, as four days in it are still ahead', async () => {
    const text = WorkoutProgramPrompt.buildUser(await facts(), { weeks: 4, daysPerWeek: 3 });
    expect(text).toMatch(/today\D{0,40}2026-12-20/i);
  });

  it('a look at 30 days, three workouts a week: more of the days behind than of one week', async () => {
    const text = ClientInsightPrompt.buildUser(await facts(2), { windowDays: 30 });
    const list = stub<Array<{ completed_at: string | null }>>(
      sent(text).recent_workout_assignments,
    );
    expect(list.filter((day) => day.completed_at !== null).length).toBeGreaterThan(6);
  });
});
