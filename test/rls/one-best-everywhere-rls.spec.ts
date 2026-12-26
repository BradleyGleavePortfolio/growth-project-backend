/**
 * EXERCISE-HISTORY-2-BE and -3-BE: the coach's Home and Roman name the same best as the client's own exercise page.
 *
 * One rule for every read (src/workout/same-exercise.ts): two saved sets are the same lift when they are the same row
 * of our own list, by the id, else the name, else an id written as words. What the list does not hold stands alone.
 *
 * The real services on a replayed Postgres: WorkoutService (GET /workouts/exercise-history), CommandCenterService
 * (GET /coach/command-center/overview?include=home) and Roman's read tools. The clock is Wednesday 2026-10-14, 13:00
 * in Los Angeles, so the coach's week starts on Monday 2026-10-12. All data is made up.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomUUID } from 'crypto';
import type { AdminPtmService } from '../../src/admin/ptm/admin-ptm.service';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import type { AuditService } from '../../src/audit/audit.service';
import type { CoachAlertsService } from '../../src/coach/coach-alerts.service';
import { CommandCenterService } from '../../src/coach/command-center/command-center.service';
import { ConsentService } from '../../src/consent/consent.service';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import type { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../../src/roman/tools/roman-read-tools';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutService } from '../../src/workout/workout.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('one-best-everywhere-rls: CI=true but no TEST_DATABASE_URL; not skipping.');
}

const NOW = new Date('2026-10-14T20:00:00.000Z');
/** One set on a workout of its own: the day, the saved name, the saved id, pounds, reps. */
type Logged = [string, string, string | null, number, number];

const SETS: Record<string, Logged[]> = {
  // A year under old and new names: the squat of August is still the best, the bench of this week is a new one.
  YEAR: [
    ['2025-11-03', 'Bench Press', null, 185, 5],
    ['2026-05-04', 'Exercise 1', 'barbell-back-squat', 220, 5], // the words an automatic plan writes
    ['2026-08-10', 'Barbell Squat', null, 225, 5],
    ['2026-09-07', 'BB  squats!', '0043', 210, 5], // an old number beside a name typed by hand
    ['2026-10-05', 'Back Squat', null, 205, 5],
    ['2026-10-13', 'Back Squat', null, 215, 5],
    ['2026-10-13', 'Barbell Bench Press', null, 190, 5],
  ],
  LOOK_ALIKE: [
    ['2026-09-01', 'Barbell Row', null, 135, 8],
    ['2026-09-08', 'Dumbbell Row', null, 60, 8],
    ['2026-10-13', 'Dumbbell Row', null, 65, 8],
  ],
  // Nothing before this week, so nothing is a new best.
  NEW: [
    ['2026-10-12', 'Back Squat', null, 300, 5],
    ['2026-10-13', 'Barbell Squat', null, 310, 5],
  ],
  // Names our list does not hold, and one that fits several of its rows.
  BY_HAND: [
    ['2026-09-01', 'My sled drag', null, 90, 10],
    ['2026-09-01', 'Flyes', null, 40, 10],
    ['2026-10-12', 'my sled drag', null, 100, 10],
    ['2026-10-12', 'Dumbbell Fly', null, 50, 10],
  ],
  // Three names of one press in one week; a deadlift that only ties; a Romanian deadlift with one rep more.
  SAME_WEEK: [
    ['2026-09-01', 'Overhead Press', null, 100, 5],
    ['2026-09-02', 'Conventional Deadlift', null, 300, 5],
    ['2026-09-03', 'RDL', null, 200, 5],
    ['2026-10-12', 'OHP', null, 105, 5],
    ['2026-10-13', 'Military Press', null, 110, 5],
    ['2026-10-14', 'Overhead Press', null, 107.5, 5],
    ['2026-10-13', 'Deadlift', null, 300, 5],
    ['2026-10-13', 'Romanian Deadlift', null, 200, 6],
  ],
  // The id of one row beside the name of another: the page counts such a set for both.
  TWO_ROWS: [
    ['2026-09-01', 'Back Squat', null, 300, 5],
    ['2026-09-02', 'Front Squat', null, 100, 5],
    ['2026-10-13', 'Back Squat', 'seed:legs-002', 200, 5],
  ],
  // Saved under an id of the row and a name our list does not hold: before this week, and this week.
  BY_ID: [
    ['2026-09-01', 'Exercise 1', 'barbell-back-squat', 240, 5],
    ['2026-09-02', 'Back Squat', null, 200, 5],
    ['2026-10-13', 'Back Squat', null, 220, 5],
    ['2026-09-01', 'Deadlift', null, 300, 5],
    ['2026-10-13', 'Exercise 2', 'deadlift', 310, 5],
  ],
  // Our list knows only half of a set, its id or its name; the page then also counts the sets with the other half.
  HALF_KNOWN: [
    ['2026-09-01', 'House squat day', null, 300, 5],
    ['2026-09-02', 'Back Squat', null, 200, 5],
    ['2026-10-13', 'House squat day', 'seed:legs-001', 250, 5],
    ['2026-09-01', 'House press day', 'ex-bench', 200, 5],
    ['2026-09-02', 'Bench Press', null, 150, 5],
    ['2026-10-13', 'Bench Press', 'ex-bench', 190, 5],
  ],
  // EXERCISE-HISTORY-3-BE from here. The plainest case: the heavier set of August has the same name.
  SAME_NAME: [
    ['2026-08-10', 'Back Squat', null, 225, 5],
    ['2026-10-05', 'Back Squat', null, 205, 5],
    ['2026-10-13', 'Back Squat', null, 215, 5],
  ],
  // Lighter sets of the same name with no id, before a set of this week that has one.
  ID_LATER: [
    ['2026-09-01', 'House row day', null, 90, 5],
    ['2026-10-13', 'House row day', 'ex-row', 100, 5],
    ['2026-09-01', 'Barbell Row', null, 90, 5],
    ['2026-10-13', 'Barbell Row', 'seed:pull-003', 100, 5],
  ],
  // Dated the day after the coach's today: no win of this day.
  TOMORROW: [
    ['2026-09-01', 'Front Squat', null, 100, 5],
    ['2026-10-15', 'Front Squat', null, 120, 5],
  ],
  // The first day of the 52 weeks before this week counts, the day before it does not.
  LAST_YEAR: [
    ['2025-10-13', 'Front Squat', null, 100, 5],
    ['2026-10-13', 'Front Squat', null, 110, 5],
    ['2025-10-12', 'Leg Press', null, 200, 5],
    ['2026-10-13', 'Leg Press', null, 210, 5],
  ],
  // Pounds from kilograms, written in two ways: to a tenth of a pound each pair is one weight.
  TENTHS: [
    ['2026-09-01', 'Back Squat', null, 220.462, 5],
    ['2026-10-13', 'Barbell Squat', null, 220.5, 5],
    ['2026-09-01', 'Deadlift', null, 220.54, 5],
    ['2026-10-13', 'Deadlift', null, 220.46, 6],
  ],
  // Lifts people ask for in the plural or by a row's one-word name.
  ONE_WORD: [
    ['2026-09-01', 'Back Squat', null, 225, 5],
    ['2026-09-01', 'Deadlift', null, 315, 5],
    ['2026-09-01', 'Dip', null, 45, 8],
    ['2026-09-01', 'Forward Lunge', null, 95, 8],
    ['2026-09-01', 'Lying Triceps Extension', null, 100, 8],
    ['2026-09-02', 'Skullcrusher', null, 80, 8],
  ],
  // The other coach's client, with the same lifts.
  OTHER: [
    ['2026-08-10', 'Barbell Squat', null, 405, 5],
    ['2026-10-13', 'Back Squat', null, 415, 5],
  ],
};

(DB_URL ? describe : describe.skip)('EXERCISE-HISTORY-2-BE: one best everywhere', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const scope = new SubCoachScopeService(prisma);
  const audit = cast<AuditService>({ write: jest.fn(async () => undefined) });
  const command = new CommandCenterService(
    prisma,
    cast<AdminPtmService>({}),
    cast<CoachAlertsService>({}),
    scope,
    new ConsentService(prisma, audit, scope),
  );
  const workouts = new WorkoutService(
    prisma,
    cast<PtmService>({ emit: jest.fn() }),
    cast<ClientAIContextService>({ invalidateForUser: jest.fn() }),
  );
  const tools = new RomanReadToolbox(prisma, cast<RomanTimelineReader>({}));
  const [COACH, OTHER_COACH] = [randomUUID(), randomUUID()];
  const ids = Object.fromEntries(Object.keys(SETS).map((who) => [who, randomUUID()]));
  const nameOf = (id: string) => Object.keys(ids).find((who) => ids[who] === id);

  /** The lifting wins on a coach's Home: who, the name shown, pounds, reps. */
  const wins = async (coach: string) => {
    const { home } = await command.getOverview(coach, { home: true, now: NOW });
    return (home?.wins.items ?? [])
      .flatMap((w) =>
        w.kind === 'lifting_best'
          ? [[nameOf(w.client_id), w.exercise, w.weight_lbs, w.reps] as const]
          : [],
      )
      .sort((a, b) => (a.join() < b.join() ? -1 : 1));
  };
  const page = (who: string, name: string) => workouts.getExerciseHistory(ids[who], { name });
  type Told = {
    sessions: Array<{ date: string; exercise: string; top_set: { weight_lbs: number } }>;
    changes: Array<{ exercise: string; sessions: number; change: { top_weight_lbs: number } }>;
  };
  const roman = async (who: string, exercise: string) => {
    const window = { from: '2026-04-20', to: '2026-10-14' };
    const caller = { id: ids[who], role: 'student' };
    const input = { exercise, ...window };
    const r = await tools.run(caller, 'exercise_history', input, { now: NOW });
    expect(r).toMatchObject({ ok: true, truncated: false });
    return cast<Told>(JSON.parse(r.content));
  };
  const lifted = (sessions: Array<{ date: string; top_set: { weight_lbs: number } | null }>) =>
    sessions.map((s) => [s.date, s.top_set?.weight_lbs]);

  beforeAll(async () => {
    const people = [
      [COACH, 'coach', null],
      [OTHER_COACH, 'coach', null],
      ...Object.entries(ids).map(
        ([who, id]) => [id, 'student', who === 'OTHER' ? OTHER_COACH : COACH] as const,
      ),
    ] as const;
    for (const [id, role, coach_id] of people) {
      await prisma.user.create({
        data: {
          id,
          supabase_id: id,
          email: `obe-${id}@example.test`,
          name: 'Made up',
          role,
          coach_id,
        },
      });
    }
    for (const id of [COACH, OTHER_COACH]) {
      const data = { user_id: id, invite_code: `obe-${id}`, timezone: 'America/Los_Angeles' };
      await prisma.coachProfile.create({ data });
    }
    for (const [who, sets] of Object.entries(SETS)) {
      for (const [date, exercise_name, exercise_external_id, lbs, reps] of sets) {
        await prisma.workoutSession.create({
          data: {
            user_id: ids[who],
            date: new Date(`${date}T00:00:00.000Z`),
            created_at: new Date(`${date}T18:00:00.000Z`),
            workout_name: 'Made up',
            workout_type: 'strength',
            exercises: {
              create: {
                exercise_name,
                exercise_external_id,
                muscle_group: 'legs',
                sets_completed: 2,
                reps_per_set: [reps, reps],
                weight_per_set: [lbs - 10, lbs],
              },
            },
          },
        });
      }
    }
  });
  afterAll(() => prisma.$disconnect());

  describe("the coach's Home", () => {
    it('a new best is new against every set of the lift, whatever name it was saved with', async () => {
      expect(await wins(COACH)).toEqual([
        ['BY_HAND', 'my sled drag', 100, 10],
        ['BY_ID', 'Exercise 2', 310, 5],
        ['ID_LATER', 'Barbell Row', 100, 5],
        ['ID_LATER', 'House row day', 100, 5],
        ['LAST_YEAR', 'Front Squat', 110, 5],
        ['LOOK_ALIKE', 'Dumbbell Row', 65, 8],
        ['SAME_WEEK', 'Military Press', 110, 5],
        ['SAME_WEEK', 'Romanian Deadlift', 200, 6],
        ['TENTHS', 'Deadlift', 220.5, 6],
        ['YEAR', 'Barbell Bench Press', 190, 5],
      ]);
    });

    it("every one of them is the best on the client's own page of that name", async () => {
      const shown = [...(await wins(COACH)), ...(await wins(OTHER_COACH))];
      expect(shown.length).toBeGreaterThan(0);
      for (const [who, name, weight_lbs, reps] of shown) {
        const { best } = await page(who ?? '', name);
        expect([who, name, best?.top_set]).toEqual([who, name, { weight_lbs, reps, unit: null }]);
      }
    });

    it('a set our list knows by its id or its name alone is no best while the page of both holds a heavier one', async () => {
      expect((await wins(COACH)).filter(([who]) => who === 'HALF_KNOWN')).toEqual([]);
      for (const [name, exercise_id, weight_lbs] of [
        ['House squat day', 'seed:legs-001', 300],
        ['Bench Press', 'ex-bench', 200],
      ] as const) {
        const { best } = await workouts.getExerciseHistory(ids.HALF_KNOWN, { name, exercise_id });
        expect([name, best?.top_set?.weight_lbs]).toEqual([name, weight_lbs]);
      }
    });

    it('a heavier set of the same name before this week is still the best', async () => {
      expect((await wins(COACH)).filter(([who]) => who === 'SAME_NAME')).toEqual([]);
      expect((await page('SAME_NAME', 'Back Squat')).best).toMatchObject({
        date: '2026-08-10',
        top_set: { weight_lbs: 225 },
      });
    });

    it("a set dated after the coach's today is no win yet", async () => {
      expect((await wins(COACH)).filter(([who]) => who === 'TOMORROW')).toEqual([]);
    });

    it('a set is measured against the 52 weeks before this week, the first day of them included', async () => {
      expect((await wins(COACH)).filter(([who]) => who === 'LAST_YEAR')).toEqual([
        ['LAST_YEAR', 'Front Squat', 110, 5],
      ]);
    });

    it('weights count to a tenth of a pound, as on the page', async () => {
      // 220.462 and 220.5 are a tie; 220.54 for 5 and 220.46 for 6 are one weight with a repetition more.
      expect((await wins(COACH)).filter(([who]) => who === 'TENTHS')).toEqual([
        ['TENTHS', 'Deadlift', 220.5, 6],
      ]);
      const { best } = await page('TENTHS', 'Back Squat');
      expect([best?.date, best?.top_set?.weight_lbs]).toEqual(['2026-09-01', 220.5]);
    });

    it("another coach reads the wins of that coach's own client only", async () => {
      expect(await wins(OTHER_COACH)).toEqual([['OTHER', 'Back Squat', 415, 5]]);
    });
  });

  describe("Roman's exercise tool", () => {
    it('finds a lift under its other names and ids, with the numbers of the page', async () => {
      const own = await page('YEAR', 'Back Squat');
      expect(own.best?.top_set?.weight_lbs).toBe(225);
      for (const asked of ['back squat', 'Barbell Squat', 'high bar squat']) {
        const told = await roman('YEAR', asked);
        expect([asked, lifted(told.sessions)]).toEqual([asked, lifted(own.sessions)]);
        // One lift, told once, from the first set to the last.
        expect(told.changes).toEqual([
          expect.objectContaining({
            exercise: 'Back Squat',
            sessions: 5,
            change: expect.objectContaining({ top_weight_lbs: -5 }),
          }),
        ]);
      }
      expect(lifted((await roman('SAME_WEEK', 'RDL')).sessions)).toEqual([
        ['2026-10-13', 200],
        ['2026-09-03', 200],
      ]);
    });

    it('keeps two look-alike lifts apart', async () => {
      expect(lifted((await roman('LOOK_ALIKE', 'barbell row')).sessions)).toEqual([
        ['2026-09-01', 135],
      ]);
      expect(lifted((await roman('LOOK_ALIKE', 'dumbbell row')).sessions)).toEqual([
        ['2026-10-13', 65],
        ['2026-09-08', 60],
      ]);
    });

    it('a word that fits many rows finds every name that holds it', async () => {
      const names = async (who: string, asked: string) =>
        (await roman(who, asked)).sessions.map((s) => s.exercise);
      expect(await names('LOOK_ALIKE', 'row')).toEqual([
        'Dumbbell Row',
        'Dumbbell Row',
        'Barbell Row',
      ]);
      // The word is a name of the back squat too, so the set saved as "Exercise 1" under its id is there.
      expect(await names('YEAR', 'squat')).toEqual([
        'Back Squat',
        'Back Squat',
        'BB  squats!',
        'Barbell Squat',
        'Exercise 1',
      ]);
      expect(await names('BY_HAND', 'sled')).toEqual(['my sled drag', 'My sled drag']);
    });

    it.each([
      ['squats', 225],
      ['squat', 225],
      ['deadlifts', 315],
      ['Deadlift', 315],
      ['dips', 45],
      ['lunges', 95],
      ['Skullcrusher', 100],
      ['skullcrushers', 100],
    ])('"%s" finds the best of the page', async (asked, weight_lbs) => {
      const { best } = await page('ONE_WORD', asked);
      expect([asked, best?.top_set?.weight_lbs]).toEqual([asked, weight_lbs]);
      const told = (await roman('ONE_WORD', asked)).sessions.map((s) => s.top_set.weight_lbs);
      expect([asked, Math.max(0, ...told)]).toEqual([asked, weight_lbs]);
    });

    it("never holds another person's set", async () => {
      expect(lifted((await roman('OTHER', 'back squat')).sessions)).toEqual([
        ['2026-10-13', 415],
        ['2026-08-10', 405],
      ]);
      expect((await roman('LOOK_ALIKE', 'back squat')).sessions).toEqual([]);
      for (const asked of ['squats', 'deadlifts', 'Skullcrusher']) {
        expect((await roman('LOOK_ALIKE', asked)).sessions).toEqual([]);
      }
    });
  });
});
