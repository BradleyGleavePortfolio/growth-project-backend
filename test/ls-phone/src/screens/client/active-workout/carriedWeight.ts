/**
 * LOGGER-WEEK-ONE-M: one weight is typed once. The weight of a set that is done goes to the later sets of the same exercise
 * that hold none, and each keeps the set it came from (`carriedFrom`): a correction there moves on to it, and last time's
 * numbers take its place when they arrive late. The mark is saved with the workout, so it is there after Resume too.
 * A number the client typed, a done set and the coach's own 0 carry no mark and are never changed. Reps are never copied.
 */
import type { SessionExercise, SessionSet } from './types';

const carried = (s: SessionSet) => s.carriedFrom !== undefined;
const ownNumber = ({ carriedFrom: _from, ...s }: SessionSet): SessionSet => s;

/** Set `from` is done: the sets that take its weight are later, not done, at 0, not the coach's 0, with no set last time at their place. */
export function carryWeight(exercise: SessionExercise, from: number, last: SessionSet[]): SessionExercise {
  const weight = exercise.sets[from]?.weight ?? 0;
  if (!(weight > 0)) return exercise;
  return {
    ...exercise,
    sets: exercise.sets.map((s, i) => (
      i > from && !s.completed && s.weight <= 0 && !s.prescribedZero && !last[i] ? { ...s, weight, carriedFrom: from } : s
    )),
  };
}

/** The client enters a weight in set `at`: it is that set's own, and the sets that still carry it take it too. */
export function enterWeight(exercise: SessionExercise, at: number, weight: number): SessionExercise {
  return {
    ...exercise,
    sets: exercise.sets.map((s, i) => (i === at ? { ...ownNumber(s), weight } : s.carriedFrom === at ? { ...s, weight } : s)),
  };
}

/** Set `at` is done with the number it carries: its own from now on, a correction elsewhere leaves it alone. */
export function ownWeight(exercise: SessionExercise, at: number): SessionExercise {
  return { ...exercise, sets: exercise.sets.map((s, i) => (i === at ? ownNumber(s) : s)) };
}

/** Last time's numbers are read after the tick: they stand where a carried weight stood. */
export function lastTimeFirst(exercise: SessionExercise, last: SessionSet[]): SessionExercise {
  if (!exercise.sets.some((s, i) => carried(s) && last[i])) return exercise;
  return { ...exercise, sets: exercise.sets.map((s, i) => (carried(s) && last[i] ? { ...ownNumber(s), weight: 0 } : s)) };
}

/** Set `at` goes, and no number changes: a set that carries its weight keeps it as its own, and the other marks move up with their set. */
export function withoutSet(exercise: SessionExercise, at: number): SessionExercise {
  return {
    ...exercise,
    // LOGGER-SUPERSET-M: a set with a round of its own moves up a round, as the sets of any other exercise do.
    sets: exercise.sets.map((s, i) => (i > at && s.round ? { ...s, round: s.round - 1 } : s)).filter((_, i) => i !== at).map((s) => {
      if (s.carriedFrom === undefined || s.carriedFrom < at) return s;
      return s.carriedFrom === at ? ownNumber(s) : { ...s, carriedFrom: s.carriedFrom - 1 };
    }),
  };
}
