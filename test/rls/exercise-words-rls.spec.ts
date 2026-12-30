/**
 * EXERCISE-HISTORY-3-BE, fix round 1: a weight no person lifts, and the words people type for a lift.
 *
 * The coach's Home (loadHomeDay), the client's exercise page (WorkoutService) and Roman's exercise tool with its real
 * limits (RomanReadToolbox) over one real Postgres. The clock is Wednesday 2026-10-14, 13:00 in Los Angeles, so the
 * coach's week starts on Monday 2026-10-12. All data is made up. Runs in rls-live-tests; gate: TEST_DATABASE_URL.
 */
import { randomUUID } from 'crypto';
import type { ClientAIContextService } from '../../src/ai/client-ai-context.service';
import { loadHomeDay } from '../../src/coach/command-center/coach-home-day';
import { findSeedByName } from '../../src/exercise-library/seed-catalog';
import { PrismaService } from '../../src/prisma.service';
import type { PtmService } from '../../src/ptm/ptm.service';
import type { RomanTimelineReader } from '../../src/roman/memory/roman-timeline.reader';
import { RomanReadToolbox } from '../../src/roman/tools/roman-read-tools';
import { WorkoutService } from '../../src/workout/workout.service';
import { cast } from '../engagement/_fake-db';
import { liveTestDatabaseUrl } from '../utils/live-test-db';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('exercise-words-rls: CI=true but no TEST_DATABASE_URL; not skipping.');
}

const NOW = new Date('2026-10-14T20:00:00.000Z');
const TODAY = '2026-10-14';
/** One saved exercise on a workout of its own: the day, the name, the id, pounds and repetitions of each set. */
type Saved = [day: string, name: string, id: string | null, lbs: number[], reps: number[]];
const set = (day: string, name: string, lb: number, reps = 5, id: string | null = null): Saved => [
  day,
  name,
  id,
  [lb],
  [reps],
];
const daysAgo = (n: number) =>
  new Date(Date.parse(`${TODAY}T00:00:00.000Z`) - n * 86_400_000).toISOString().slice(0, 10);

(DB_URL ? describe : describe.skip)('EXERCISE-HISTORY-3-BE: numbers and words', () => {
  const prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
  const workouts = new WorkoutService(
    prisma,
    cast<PtmService>({ emit: jest.fn() }),
    cast<ClientAIContextService>({ invalidateForUser: jest.fn() }),
  );
  const tools = new RomanReadToolbox(prisma, cast<RomanTimelineReader>({}));

  async function person(saved: Saved[]): Promise<string> {
    const id = randomUUID();
    await prisma.user.create({
      data: {
        id,
        supabase_id: id,
        email: `words-${id}@example.test`,
        name: 'Made up',
        role: 'student',
      },
    });
    for (const [day, exercise_name, exercise_external_id, weight_per_set, reps_per_set] of saved) {
      await prisma.workoutSession.create({
        data: {
          user_id: id,
          date: new Date(`${day}T00:00:00.000Z`),
          created_at: new Date(`${day}T18:00:00.000Z`),
          workout_name: 'Made up',
          workout_type: 'strength',
          exercises: {
            create: {
              exercise_name,
              exercise_external_id,
              muscle_group: 'legs',
              sets_completed: reps_per_set.length,
              reps_per_set,
              weight_per_set,
            },
          },
        },
      });
    }
    return id;
  }
  /** The lifting wins on the Home of a coach with these clients: the name, pounds, repetitions. */
  async function wins(clientIds: string[]) {
    const scope = {
      coachId: 'c',
      ownerCoachId: 'c',
      clientIds,
      habits: [],
      workouts: clientIds,
      weighIns: [],
      needsYou: [],
    };
    const home = await loadHomeDay(prisma, scope, 'America/Los_Angeles', NOW);
    return home.wins.items.flatMap((w) =>
      w.kind === 'lifting_best' ? [[w.exercise, w.weight_lbs, w.reps]] : [],
    );
  }
  const page = (id: string, name: string) => workouts.getExerciseHistory(id, { name });
  async function roman(id: string, exercise: string) {
    const input = { exercise, from: daysAgo(179), to: TODAY };
    const answer = await tools.run({ id, role: 'student' }, 'exercise_history', input, {
      now: NOW,
    });
    expect(answer).toMatchObject({ ok: true });
    const { sessions } = cast<{
      sessions: Array<{ exercise: string; top_set: { weight_lbs: number } }>;
    }>(JSON.parse(answer.content));
    return {
      names: [...new Set(sessions.map((s) => s.exercise))].sort(),
      count: sessions.length,
      best: Math.max(0, ...sessions.map((s) => s.top_set.weight_lbs)),
    };
  }
  afterAll(() => prisma.$disconnect());

  describe("a weight no person lifts on the coach's Home", () => {
    it.each<[string, string]>([
      ['this week', '2026-10-13'],
      ['before this week', '2026-09-01'],
    ])('saved %s by one client, it leaves the wins of the others', async (_when, day) => {
      const good = await person([
        set('2026-09-01', 'Bench Press', 100),
        set('2026-10-13', 'Bench Press', 110),
      ]);
      const odd = await person([set(day, 'Dip', 1e308), set('2026-10-12', 'Plank', 5)]);
      expect(await wins([good, odd])).toEqual([['Bench Press', 110, 5]]);
    });

    // Pounds and repetitions before this week, then this week; the win, if it is one.
    it.each<[[number, number], [number, number], [number, number] | null]>([
      [[-10, 5], [0, 5], null],
      [[0, 5], [0.04, 5], null],
      [
        [995, 5],
        [1000, 5],
        [1000, 5],
      ],
      [[1000, 5], [1000, 5], null],
      [
        [1000, 5],
        [1000.1, 5],
        [1000.1, 5],
      ],
      [
        [1_000_000, 5],
        [1_000_000.5, 5],
        [1_000_000.5, 5],
      ],
      [[3_000_000, 5], [2_000_000, 6], null],
      [
        [2e15, 5],
        [3e15, 5],
        [3e15, 5],
      ],
      [
        [1e300, 5],
        [1e306, 5],
        [1e306, 5],
      ],
      [[1e306, 5], [1e300, 6], null],
      [[1e308, 5], [1e308, 5], null],
      [[1e308, 5], [225, 5], null],
    ])('%j, then %j: the Home and the page agree', async (before, now, win) => {
      const id = await person([
        set('2026-09-01', 'Back Squat', ...before),
        set('2026-10-13', 'Barbell Squat', ...now),
      ]);
      expect(await wins([id])).toEqual(win ? [['Barbell Squat', ...win]] : []);
      const { best } = await page(id, 'Back Squat');
      if (win)
        expect(best?.top_set).toEqual({
          weight_lbs: win[0],
          reps: win[1],
          unit: null,
        });
      else if (before[0] >= 0.05) expect(best?.date).toBe('2026-09-01');
    });
  });

  describe("three rules of the coach's Home", () => {
    it('a weight that is 0 to a tenth of a pound is no earlier set to beat', async () => {
      const id = await person([
        set('2026-09-01', 'Dip', 0.04),
        set('2026-10-13', 'Dip', 10),
        set('2026-09-01', 'Pull Up', 0.05),
        set('2026-10-13', 'Pull Up', 10),
      ]);
      expect(await wins([id])).toEqual([['Pull Up', 10, 5]]);
    });

    it('inside one saved set, of two weights that are one to a tenth the one with more repetitions counts', async () => {
      const id = await person([
        set('2026-09-01', 'Back Squat', 200),
        ['2026-10-13', 'Back Squat', null, [220.5, 220.46], [5, 8]],
        ['2026-09-01', 'Deadlift', null, [220.5, 220.46], [5, 8]],
        set('2026-10-13', 'Deadlift', 220.5, 7),
      ]);
      expect(await wins([id])).toEqual([['Back Squat', 220.5, 8]]);
      expect((await page(id, 'Back Squat')).best?.top_set).toMatchObject({
        reps: 8,
      });
    });

    it('a heavier set with an id, under a name our list does not hold, beats a set of that name without one', async () => {
      const id = await person([
        set('2026-08-01', 'House row day', 80),
        set('2026-09-01', 'House row day', 120, 5, 'ex-row'),
        set('2026-10-13', 'House row day', 100),
      ]);
      expect(await wins([id])).toEqual([]);
      expect((await page(id, 'House row day')).best?.top_set?.weight_lbs).toBe(120);
    });
  });

  describe("the words people type to Roman's exercise tool", () => {
    it.each<[string, string[], string[]]>([
      ['chins', ['Chin Up', 'Weighted Chin-Up'], ['Machine Chest Press', 'Machine Row']],
      ['chin ups', ['Chin Up', 'Weighted Chin-Up'], ['Machine Chest Press']],
      ['runs', ['Easy run', 'Run'], ['Bicycle Crunch', 'Cable Crunch']],
      ['hams', ['Seated Hamstring Curl'], ['Hammer Curl']],
      ['squats', ['Back Squat', 'Sissy-Squat', 'Squat Jump'], ['Leg Press']],
      ['flies', ['Cable Flyes', 'Dumbbell Fly'], ['Butterfly Stretch']],
    ])(
      '"%s" finds the lift and no name that only holds its letters',
      async (asked, own, others) => {
        const id = await person(
          [...own, ...others].map((name, i) => set(daysAgo(i + 1), name, 50 + i)),
        );
        const { names } = await roman(id, asked);
        expect(names).toEqual(asked === 'chin ups' ? ['Chin Up'] : own);
      },
    );

    it('"bench presses" and "lateral raises" on a six-day plan reach the best of half a year', async () => {
      const plan: Array<[number, string[]]> = [
        [0, ['Bench Press', 'Lateral Raise']],
        [1, ['Incline Bench Press', 'Cable Lateral Raise']],
        [2, ['Dumbbell Bench Press', 'Machine Lateral Raise']],
        [3, ['Bench Press', 'Lateral Raise']],
        [4, ['Close Grip Bench Press', 'Cable Lateral Raise']],
        [5, ['Decline Bench Press', 'Machine Lateral Raise']],
      ];
      const id = await person(
        Array.from({ length: 25 }, (_, week) => week).flatMap((week) =>
          plan.flatMap(([day, names]) =>
            names.map((name) => set(daysAgo(7 * week + day + 1), name, week === 24 ? 100 : 60)),
          ),
        ),
      );
      for (const [asked, name] of [
        ['bench presses', 'Bench Press'],
        ['lateral raises', 'Lateral Raise'],
      ]) {
        const { best } = await page(id, name);
        expect([asked, best?.top_set?.weight_lbs]).toEqual([asked, 100]);
        expect([asked, await roman(id, asked)]).toEqual([
          asked,
          { names: [name], count: 50, best: 100 },
        ]);
      }
    });

    it('two words in the plural find their singular when this person has no set of that row', async () => {
      const id = await person([
        set('2026-10-01', 'Smith Incline Bench Press', 90),
        set('2026-10-02', 'House squat', 80),
      ]);
      expect((await roman(id, 'bench presses')).names).toEqual(['Smith Incline Bench Press']);
      expect((await roman(id, 'house squats')).names).toEqual(['House squat']);
    });

    it.each<[string, Saved]>([
      ['its name', set('2026-10-01', 'Barbell Squat', 200)],
      ['its id alone', set('2026-10-01', 'Exercise 1', 200, 5, 'seed:legs-001')],
    ])(
      'two words in the plural ask for the row alone when it is saved under %s',
      async (_h, own) => {
        const id = await person([own, set('2026-10-02', 'House Back Squat Hold', 400)]);
        expect((await roman(id, 'back squats')).names).toEqual([own[1]]);
      },
    );

    it.each(['bench', 'benches', 'row', 'squat', 'squats', 'deads'])(
      '"%s" finds every set of the page, under each name of the row and by its id',
      async (asked) => {
        const row = findSeedByName(asked);
        if (!row) throw new Error(`${asked} is no name of a row`);
        const names = [row.name, ...row.aliases];
        const saved = names.map((name, i) => set(daysAgo(i + 1), name, 100 + i));
        const id = await person([
          ...saved,
          set(daysAgo(100), 'Exercise 1', 300, 5, row.id),
          set(daysAgo(20), 'Machine Leg Extension', 400),
        ]);
        // The same lift of another person, heavier.
        await person([set(daysAgo(3), 'Exercise 1', 900, 5, row.id), set(daysAgo(3), asked, 900)]);
        const shown = await page(id, asked);
        expect([shown.sessions.length, shown.best?.top_set?.weight_lbs]).toEqual([
          names.length + 1,
          300,
        ]);
        expect(await roman(id, asked)).toEqual({
          names: [...new Set([...names, 'Exercise 1'])].sort(),
          count: names.length + 1,
          best: 300,
        });
      },
    );
  });
});
