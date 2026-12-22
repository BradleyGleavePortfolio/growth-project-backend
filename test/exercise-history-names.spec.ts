/**
 * EXERCISE-HISTORY-BE: the two smaller reads that compare lifts by the name they were saved with know every name of a
 * row of our own list, as GET /workouts/exercise-history does (its cases: test/rls/exercise-history-names-rls.spec.ts).
 */
import {
  coachStyleFromPlans,
  historyFromSessions,
} from '../src/ai/context/workout-context.service';
import { exerciseChanges, romanExerciseSession } from '../src/roman/tools/roman-exercise-history';

describe('EXERCISE-HISTORY-BE: Roman and the first-to-last change', () => {
  const session = (
    date: string,
    exercise_name: string,
    lbs: number,
    asked_unit: 'reps' | 'seconds' | null = null,
  ) =>
    romanExerciseSession({
      exercise_name,
      sets_completed: 1,
      reps_per_set: [5],
      weight_per_set: [lbs],
      rpe: null,
      asked_unit,
      workout: { date: new Date(`${date}T00:00:00.000Z`) },
    });
  const told = (sessions: ReturnType<typeof session>[]) =>
    exerciseChanges(sessions).map((c) => [c.exercise, c.sessions, c.change.top_weight_lbs]);

  it('an old name and the new name are one lift, told under the newest name', () => {
    expect(
      told([session('2026-01-05', 'Barbell Squat', 225), session('2026-06-01', 'Back Squat', 215)]),
    ).toEqual([['Back Squat', 2, -10]]);
  });

  it('two rows, a name outside the list and a timed hold stay apart', () => {
    expect(
      told([
        session('2026-01-05', 'Back Squat', 225),
        session('2026-01-06', 'Front Squat', 185),
        session('2026-01-07', 'Plank', 10),
        session('2026-01-08', 'Front Plank', 25, 'seconds'),
        session('2026-01-09', 'Sled Drag March', 90),
        session('2026-01-10', 'Sled-Drag March', 95),
      ]),
    ).toEqual([]);
  });
});

describe('EXERCISE-HISTORY-BE: what the coach builder knows of a client and of the coach', () => {
  it('sets under an old name and the new name are one history', () => {
    const set = (exercise_name: string, lbs: number) => ({
      exercise_name,
      reps_per_set: [5],
      weight_per_set: [lbs],
    });
    // Newest first.
    expect(
      historyFromSessions([
        { id: 's2', exercises: [set('Back Squat', 215)] },
        { id: 's1', exercises: [set('Barbell Squat', 225), set('My own secret move', 20)] },
      ]),
    ).toEqual([
      {
        id: 'seed:legs-001',
        last_weight_lbs: 215,
        last_reps: 5,
        best_e1rm_lbs: 262.5,
        sessions: 2,
      },
    ]);
  });

  it('a plan whose ids are words counts for the split like a plan with seed ids', () => {
    const plan = (exercise_external_id: string) => ({
      exercises: [
        {
          exercise_external_id,
          sets: 3,
          reps_or_duration_seconds: 8,
          unit: 'reps' as const,
          rest_seconds: 90,
          superset_group_id: null,
        },
      ],
    });
    const split = (refs: string[]) => coachStyleFromPlans(refs.map((ref) => plan(ref)))?.split;
    expect(split(['seed:push-001', 'seed:pull-001', 'seed:legs-001'])).toBe('push_pull_legs');
    expect(split(['barbell-bench-press', 'pull-up', 'barbell-back-squat'])).toBe('push_pull_legs');
    // An id that is no name of ours says nothing about the day.
    expect(split(['my-own-1', 'my-own-2', 'my-own-3'])).toBe('mixed');
  });
});
