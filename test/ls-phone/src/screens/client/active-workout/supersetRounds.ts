/**
 * LOGGER-SUPERSET-M: exercises done back to back, then one rest, and again. Rows next to each other with the same `superset`
 * are one block; a row alone is a normal exercise. Which set is next, when a rest begins and how long it is are answered
 * here and nowhere else. For a normal exercise every answer is what it was before there were supersets.
 */
import type { RoutineExercise, SessionExercise } from './types';

/** The workout's blocks as indexes, in order: [[0], [1, 2], [3]]. */
export function sessionBlocks(exercises: readonly SessionExercise[]): number[][] {
  const out: number[][] = [];
  exercises.forEach(({ superset }, i) => {
    if (superset !== undefined && exercises[i - 1]?.superset === superset) out[out.length - 1].push(i);
    else out.push([i]);
  });
  return out;
}

/** The longest rest a coach wrote in a superset, which is the rest after its rounds; null when none was written. */
export const longestRest = (written: ReadonlyArray<number | null | undefined>): number | null =>
  written.reduce<number | null>((most, s) => (s == null ? most : Math.max(most ?? 0, s)), null);

/**
 * What a row of the coach's workout starts with when it stands in a superset: which one, the rest after a round, and its own
 * rest for the day it stands alone. Each superset gets a number of its own: two with the same id stay two when the exercise
 * between them goes.
 */
export function supersetsIn(rows: readonly RoutineExercise[]): Array<Required<Pick<SessionExercise, 'superset' | 'restSec' | 'ownRestSec'>> | undefined> {
  return rows.map(({ supersetGroupId: id, restSec: ownRestSec }, i) => {
    const same = (at: number) => !!id && rows[at]?.supersetGroupId === id;
    let [from, to] = [i, i];
    while (same(from - 1)) from -= 1;
    while (same(to + 1)) to += 1;
    const rest = longestRest(rows.slice(from, to + 1).map((r) => (r.restEmpty ? null : r.restSec))) ?? 60;
    return from === to ? undefined : { superset: from, restSec: rest, ownRestSec };
  });
}

/** The round a set stands in, from 0: its place, but for an exercise that was swapped in on the way. */
export const roundOf = (exercise: SessionExercise, set: number): number => exercise.sets[set].round ?? set;
/** Its first set to do. One that was swapped away has none: a set of it that is opened again waits for a tap of its own. */
const firstOpen = (exercise: SessionExercise) => (exercise.swappedAway ? -1 : exercise.sets.findIndex((s) => !s.completed));
/** The earliest round this exercise still has a set to do in. */
const openRound = (exercise: SessionExercise) => (firstOpen(exercise) < 0 ? Infinity : roundOf(exercise, firstOpen(exercise)));

/** Where a set stands: its block, and the exercise and the set as the workout's list counts them. */
export interface NextSet { block: number; exercise: number; set: number }

/**
 * The next set: in the first block with a set to do the lowest round, and in that round the first exercise. `from`: the
 * search begins at the block of this exercise and goes round. Null: every set is done.
 */
export function nextSet(exercises: readonly SessionExercise[], from = 0): NextSet | null {
  const blocks = sessionBlocks(exercises);
  const first = Math.max(0, blocks.findIndex((b) => b.includes(from)));
  for (let k = 0; k < blocks.length; k += 1) {
    const block = (first + k) % blocks.length;
    const exercise = blocks[block].reduce((best, i) => (openRound(exercises[i]) < openRound(exercises[best]) ? i : best));
    if (firstOpen(exercises[exercise]) >= 0) return { block, exercise, set: firstOpen(exercises[exercise]) };
  }
  return null;
}

/**
 * This set is done: is its round? Yes when no other exercise of the superset has the round still to do. One that was passed
 * over, with an open set in an earlier round, does not hold the round open: who leaves an exercise out would never rest.
 */
export const closesRound = (exercises: readonly SessionExercise[], exercise: number, set: number): boolean =>
  (sessionBlocks(exercises).find((b) => b.includes(exercise)) ?? [])
    .every((i) => i === exercise || openRound(exercises[i]) !== roundOf(exercises[exercise], set));

/** The exercises of a block (or of a list that is one) without those that were swapped away: they take no further part. */
export const partsOf = (exercises: readonly SessionExercise[], block: readonly number[] = exercises.map((_, i) => i)): number[] =>
  block.filter((i) => !exercises[i].swappedAway);

/**
 * After a row or a set has gone. An exercise that was swapped away goes with the last of its sets; a superset that is left
 * with one exercise is none any more, and its rows are normal exercises again, each with the rest the coach wrote for it.
 */
export function withoutLone(all: SessionExercise[]): SessionExercise[] {
  const exercises = all.filter((e) => !e.swappedAway || e.sets.length > 0);
  const lone = new Set(sessionBlocks(exercises).filter((b) => partsOf(exercises, b).length < 2).flat());
  return exercises.map((exercise, i) => {
    if (exercise.superset === undefined || !lone.has(i)) return exercise;
    const { superset: _superset, swappedAway: _away, ownRestSec, sets, ...rest } = exercise;
    return { ...rest, ...(ownRestSec === undefined ? {} : { restSec: ownRestSec }), sets: sets.map(({ round: _round, ...set }) => set) };
  });
}
