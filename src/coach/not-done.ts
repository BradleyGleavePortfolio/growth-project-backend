import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { findSeedById, findSeedByName } from '../exercise-library/seed-catalog';
import { visibleAssignmentExercises } from '../workout-builder/assignment-exercises';
import { isWhole } from '../workout-builder/plan-day-edits';
import { parseAssignmentRows } from '../workout-builder/plan-exercise-fields';
import {
  ROMAN_APPLIED_PROPOSALS,
  romanAdjustedSets,
} from '../workout-builder/workout-builder.service';
import { rowOf } from '../workout/same-exercise';

/** SKIPPED-SEEN-BE: an exercise of the coach that was not done in full; with no set done it was skipped. */
export interface NotDone {
  plan_order: number;
  exercise_external_id: string;
  asked_sets: number;
  done_sets: number;
}

/** An exercise of the coach and the one the client did in its place; null when our list does not hold that one. */
export interface Swapped {
  plan_order: number;
  exercise_external_id: string;
  done_exercise_external_id: string | null;
}

/** Both null: not known. */
export interface AgainstPlan {
  not_done: NotDone[] | null;
  swapped: Swapped[] | null;
}
export const NOT_KNOWN: AgainstPlan = { not_done: null, swapped: null };

/** What againstPlan reads of a planned day. */
export const PLANNED_DAY = {
  id: true,
  completion_payload: true,
  snapshot: { select: { exercises_json: true } },
  adjustment_proposals: ROMAN_APPLIED_PROPOSALS,
} satisfies Prisma.ClientWorkoutAssignmentSelect;

/** And of each workout. */
export const LOGGED_WORKOUT = {
  exercises: {
    select: {
      ...{ plan_assignment_id: true, plan_order: true, sets_completed: true },
      exercise_name: true,
    },
  },
} satisfies Prisma.WorkoutSessionSelect;

type Day = Prisma.ClientWorkoutAssignmentGetPayload<{ select: typeof PLANNED_DAY }>;
type Workout = Prisma.WorkoutSessionGetPayload<{ select: typeof LOGGED_WORKOUT }>;

const NUMBER = z.int().min(0).nullish();
/** More than a workout holds. A longer list is not read, and the save counts as none. */
const LONGEST = 200;
const list = <T extends z.ZodType>(one: T) =>
  z.custom<unknown[]>((v) => Array.isArray(v) && v.length <= LONGEST).pipe(z.array(one));
/**
 * The phone's save at Finish, open JSON: these fields and nothing else are read. `plan_order` stands on the coach's
 * exercises (newer apps only), `instead_of` on one that was swapped in for them. One odd value and the whole save
 * counts as none, so nothing is told from half of it. A name is looked up and compared, never handed on.
 */
const SAVE = z.object({
  exercises: list(
    z.object({
      plan_order: NUMBER,
      instead_of: NUMBER,
      exerciseName: z.string().max(200).catch(''),
      sets: list(z.object({ status: z.enum(['completed', 'skipped']) })),
    }),
  ),
});

const doneIn = ({ sets }: z.infer<typeof SAVE>['exercises'][number]): number =>
  sets.filter((s) => s.status === 'completed').length;
const sum = (counts: number[]): number => counts.reduce((all, n) => all + n, 0);
/** One exercise, however it was typed: its row on our list, else the name itself. */
const byName = (name: string): string => findSeedByName(name)?.id ?? name.trim().toLowerCase();
/** The things of each key, sorted once. */
function grouped<T>(things: readonly T[], keyOf: (one: T) => unknown): (key: unknown) => T[] {
  const groups = new Map<unknown, T[]>();
  for (const one of things) {
    const group = groups.get(keyOf(one)) ?? [];
    group.push(one);
    groups.set(keyOf(one), group);
  }
  return (key) => groups.get(key) ?? [];
}

/** The workouts that name a planned day, by its id. */
export function workoutsOfDay(workouts: readonly Workout[]): (id: string) => Workout[] {
  const named = workouts.flatMap((w) =>
    [...new Set(w.exercises.map((e) => e.plan_assignment_id))].map((id) => ({ id, w })),
  );
  const of = grouped(named, ({ id }) => id);
  return (id) => of(id).map(({ w }) => w);
}

/**
 * Each exercise of the coach on this day with what the client did of it, in the plan's order: the day as it was frozen,
 * with the set counts the coach approved, against every set of `workouts`, all those that name the day.
 *
 * Null when it is not known, never a guess: no frozen copy (the plan may have changed since) or one that can not be
 * read; a number that is not on the day, so another version of it was trained; exercises on no plan that are not, by
 * name, the ones the save tells of, as nobody can say whether they were added or stood in for one of the coach's, or
 * one that stood in with other sets than in the save, so it was edited since; a coach's exercise with sets missing
 * that the save also has as one on no plan elsewhere (two swapped for each other, or added again and done there).
 */
function compared(day: Day, workouts: readonly Workout[]) {
  const frozen = visibleAssignmentExercises({ snapshot: day.snapshot });
  const rows = parseAssignmentRows(frozen);
  if (!isWhole(frozen, rows)) return null;

  const sets = workouts.flatMap((w) => w.exercises);
  const logged = sets.filter((s) => s.plan_assignment_id === day.id);
  const read = SAVE.safeParse(day.completion_payload);
  const saved = read.success ? read.data.exercises : [];
  // Only a newer app numbers the coach's exercises; it tells of every other one with a set done.
  const newer = saved.some((e) => e.plan_order != null);
  const others = saved.flatMap((e) => {
    const done = newer && e.plan_order == null ? doneIn(e) : 0;
    return done ? [{ instead_of: e.instead_of, name: byName(e.exerciseName), done }] : [];
  });
  const onNoPlan = sets.filter((s) => s.plan_assignment_id === null && s.sets_completed > 0);
  const othersOf = grouped(others, (e) => e.name);
  const loggedOf = grouped(onNoPlan, (s) => byName(s.exercise_name));
  const asSaved = [...new Set(others.map((e) => e.name))].every((name) => {
    const [then, now] = [othersOf(name), loggedOf(name)];
    const counts = [then.map((e) => e.done), now.map((s) => s.sets_completed)];
    // The sets of one the client added say nothing about the coach's exercises.
    if (then.every((e) => e.instead_of == null)) return then.length === now.length;
    return counts[0].sort().join() === counts[1].sort().join();
  });
  if (onNoPlan.length !== others.length || !asSaved) return null;

  const numbers = new Set(rows.map((r) => r.order));
  const named = saved.flatMap((e) => e.plan_order ?? e.instead_of ?? []);
  const all = [...logged.map((s) => s.plan_order), ...named];
  if (all.some((n) => n === null || !numbers.has(n))) return null;

  const approved = romanAdjustedSets(day.adjustment_proposals);
  const askedOf = new Map(approved.map((r) => [r.order, r.sets]));
  const ownOf = grouped(logged, (s) => s.plan_order);
  const insteadOf = grouped(others, (e) => e.instead_of);
  const savedAs = grouped(saved, (e) => e.plan_order);
  const told = rows.map(({ order, exercise_external_id, sets: asked }) => {
    const own = ownOf(order).map((s) => s.sets_completed);
    const stoodIn = insteadOf(order);
    const same = rowOf(exercise_external_id, undefined)?.id;
    return {
      row: { plan_order: order, exercise_external_id },
      asked_sets: askedOf.get(order) ?? asked,
      done_sets: sum([...own, ...stoodIn.map((e) => e.done)]),
      // Swapped back to the coach's own exercise: its sets count, and it stood in for nothing.
      stoodIn: stoodIn.flatMap((e) => (e.name === same ? [] : [findSeedById(e.name)?.id ?? null])),
      names: [same, ...savedAs(order).map((e) => byName(e.exerciseName))],
    };
  });
  const elsewhere = told.some(
    ({ row, names, asked_sets, done_sets }) =>
      done_sets < asked_sets &&
      names.some((name) => othersOf(name).some((e) => e.instead_of !== row.plan_order)),
  );
  return elsewhere ? null : told;
}

/** What the coach reads of the day, told from all workouts that name it (see compared). An empty list: nothing. */
export function againstPlan(day: Day, workouts: readonly Workout[]): AgainstPlan {
  const rows = compared(day, workouts);
  if (!rows) return NOT_KNOWN;
  return {
    not_done: rows
      .filter((r) => r.done_sets < r.asked_sets)
      .map(({ row, asked_sets, done_sets }) => ({ ...row, asked_sets, done_sets })),
    swapped: rows.flatMap(({ row, stoodIn }) =>
      stoodIn.map((done_exercise_external_id) => ({ ...row, done_exercise_external_id })),
    ),
  };
}

/** ROMAN-COUNTS-BE: a planned day in three numbers; all null when it is not known. */
export interface DayCounts {
  sets_assigned: number | null;
  /** More sets of one exercise than asked do not make up for another one. */
  sets_done: number | null;
  exercises_skipped: number | null;
}

/** The same comparison in numbers, without a name. No workout names the day: not known, it may still be ahead. */
export function dayCounts(day: Day, workouts: readonly Workout[]): DayCounts {
  const rows = workouts.length ? compared(day, workouts) : null;
  if (!rows) return { sets_assigned: null, sets_done: null, exercises_skipped: null };
  return {
    sets_assigned: sum(rows.map((r) => r.asked_sets)),
    sets_done: sum(rows.map((r) => Math.min(r.done_sets, r.asked_sets))),
    exercises_skipped: rows.filter((r) => r.asked_sets > 0 && r.done_sets === 0).length,
  };
}

/** CALL-PAGE: the exercises of a planned day whose time has come. */
export interface DayMovements {
  planned: number;
  /** Every set that was asked for, in the exercise itself or in the one that stood in for it. */
  done: number;
  /** Some of the sets, not all. */
  partly: number;
}

/**
 * The same comparison, exercise by exercise. A day that was never finished and that no workout names was not done; one
 * that was finished and that no workout names is not known, and so is one that cannot be compared.
 */
export function dayMovements(
  day: Day,
  workouts: readonly Workout[],
  finished: boolean,
): DayMovements | null {
  const rows = finished && !workouts.length ? null : compared(day, workouts);
  if (!rows) return null;
  const asked = rows.filter((r) => r.asked_sets > 0);
  const done = asked.filter((r) => r.done_sets >= r.asked_sets).length;
  return {
    planned: asked.length,
    done,
    partly: asked.filter((r) => r.done_sets > 0).length - done,
  };
}
