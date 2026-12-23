/**
 * exercise_history (R11-T1): the caller's own logged sets for one exercise,
 * scoped through the workout (`workout.user_id = callerId`; ExerciseSet has no
 * owner column). Numbers are computed here: weights in lb as logged (0 = a
 * bodyweight set); est. 1RM is Epley, w * (1 + reps / 30), with the valid-set
 * filter of src/ai/context/workout-context.service.ts:57. ROMAN-HISTORY-UNIT-BE:
 * each session carries the unit stored on its set (asked_unit), null when none
 * was; a 'seconds' session (a timed hold) gets no 1RM or volume.
 */

import type { PlanExerciseUnit, Prisma } from '@prisma/client';
import { PrismaService } from '../../prisma.service';
import { sanitizePromptInput } from '../../ai/utils/sanitize-prompt-input';
import { inSingular } from '../../exercise-library/seed-catalog';
import { rowOf, setsOfSameExercise } from '../../workout/same-exercise';
import { dateOnly } from '../context/roman-client-context.service';

export const EXERCISE_HISTORY_LIMITS = Object.freeze({
  max_sessions: 60,
  default_days: 90,
  max_days: 180,
  max_changes: 8,
});

export interface ExerciseSetRow {
  exercise_name: string;
  sets_completed: number;
  reps_per_set: number[];
  weight_per_set: number[];
  rpe: number | null;
  workout: { date: Date };
  /** The plan's stored unit for the counts; readExerciseSets selects it, GET /workouts/exercise-history reads its own. */
  asked_unit?: PlanExerciseUnit | null;
  /** Which exercise it is, for exerciseChanges; no answer holds it. */
  exercise_external_id?: string | null;
}

export type ExerciseSession = ReturnType<typeof summarizeExerciseSet>;
export type RomanExerciseSession = ReturnType<typeof romanExerciseSession>;

const round1 = (n: number): number => Math.round(n * 10) / 10;
const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);

/** Epley estimated one-rep max, or null outside 1-30 reps / 0 < w <= 2000. */
export function epley1rm(w: number, reps: number): number | null {
  if (!(finite(w) && finite(reps) && reps >= 1 && reps <= 30 && w > 0 && w <= 2_000)) return null;
  return round1(w * (1 + reps / 30));
}

export function summarizeExerciseSet(row: ExerciseSetRow) {
  const n = Math.max(row.reps_per_set.length, row.weight_per_set.length);
  const reps: number[] = [];
  const weights: number[] = [];
  let top: { weight_lbs: number; reps: number } | null = null;
  let best: number | null = null;
  let volume = 0;
  for (let i = 0; i < n; i++) {
    const r = finite(row.reps_per_set[i]) ? Math.max(0, Math.round(row.reps_per_set[i])) : 0;
    const w = finite(row.weight_per_set[i]) ? Math.max(0, round1(row.weight_per_set[i])) : 0;
    reps.push(r);
    weights.push(w);
    volume += w * r;
    if (r >= 1 && (!top || w > top.weight_lbs || (w === top.weight_lbs && r > top.reps))) {
      top = { weight_lbs: w, reps: r };
    }
    const e1 = epley1rm(w, r);
    if (e1 !== null && (best === null || e1 > best)) best = e1;
  }
  return {
    date: row.workout.date.toISOString().slice(0, 10),
    exercise: sanitizePromptInput(row.exercise_name, 60).trim() || 'Exercise',
    sets: finite(row.sets_completed) ? row.sets_completed : reps.length,
    reps_per_set: reps,
    weight_per_set_lbs: weights,
    rpe: finite(row.rpe) ? round1(row.rpe) : null,
    top_set: top,
    est_1rm_lbs: best,
    volume_lbs: Math.round(volume),
  };
}

/**
 * ROMAN-HISTORY-UNIT-BE: a session as Roman's tool sends it. unit is the set's
 * stored asked_unit, null when none was stored (never guessed). A 'seconds'
 * session counts seconds held, so no rep math: no Epley 1RM and no weight x
 * count volume. The shared summarizeExerciseSet stays as it is.
 */
export function romanExerciseSession(row: ExerciseSetRow) {
  const s = summarizeExerciseSet(row);
  const unit = row.asked_unit ?? null;
  const held = unit === 'seconds';
  return {
    ...s,
    est_1rm_lbs: held ? null : s.est_1rm_lbs,
    volume_lbs: held ? null : s.volume_lbs,
    unit,
  };
}

/**
 * First-vs-last change per exercise (a row of our list under any of its
 * names or ids, else the name), never mixing two exercises one search matched
 * ("bench" -> Bench Press, Incline Bench Press), nor a timed hold ('seconds') with any other session. `sessions` oldest first,
 * `savedIds` the ids they were saved with, in the same order; an
 * exercise logged once has no change. unit: the one its sessions share, else null.
 */
export function exerciseChanges(
  sessions: readonly RomanExerciseSession[],
  savedIds: ReadonlyArray<string | null | undefined> = [],
) {
  const groups = new Map<string, RomanExerciseSession[]>();
  for (const [i, s] of sessions.entries()) {
    const k = `${s.unit === 'seconds' ? 's' : 'n'} ${rowOf(savedIds[i], s.exercise)?.id ?? s.exercise.toLowerCase().replace(/\s+/g, ' ')}`;
    groups.set(k, [...(groups.get(k) ?? []), s]);
  }
  type N = number | null | undefined;
  const diff = (a: N, b: N) => (finite(a) && finite(b) ? round1(b - a) : null);
  const pct = (a: N, b: N) =>
    finite(a) && finite(b) && a > 0 ? round1(((b - a) / a) * 100) : null;
  const point = (s: RomanExerciseSession) => ({
    date: s.date,
    top_set: s.top_set,
    est_1rm_lbs: s.est_1rm_lbs,
    volume_lbs: s.volume_lbs,
  });
  return [...groups.values()]
    .filter((g) => g.length >= 2)
    .sort((a, b) => b.length - a.length)
    .slice(0, EXERCISE_HISTORY_LIMITS.max_changes)
    .map((g) => {
      const [first, last] = [g[0], g[g.length - 1]];
      return {
        exercise: last.exercise,
        sessions: g.length,
        first: point(first),
        last: point(last),
        change: {
          top_weight_lbs: diff(first.top_set?.weight_lbs, last.top_set?.weight_lbs),
          est_1rm_lbs: diff(first.est_1rm_lbs, last.est_1rm_lbs),
          est_1rm_pct: pct(first.est_1rm_lbs, last.est_1rm_lbs),
          volume_lbs:
            finite(first.volume_lbs) && finite(last.volume_lbs)
              ? last.volume_lbs - first.volume_lbs
              : null,
        },
        unit: g.every((s) => s.unit === last.unit) ? last.unit : null,
      };
    });
}

/** Whether a part of setsOfSameExercise lists any name or id this person saved. */
const holdsAnySaved = (part: Prisma.ExerciseSetWhereInput): boolean =>
  [part.exercise_name, part.exercise_external_id].some(
    (f) => typeof f === 'object' && Array.isArray(f?.in) && f.in.length > 0,
  );

/**
 * The caller's matching sets on workouts dated [from, to], newest first, cap + 1 rows. EXERCISE-HISTORY-2-BE: a name
 * of our list also finds the sets the exercise page counts for that exercise, saved under any other name or id of it.
 * One word ("bench") finds the names that hold it as well. A plural is also read in the singular, where a word starts:
 * "chins" is no machine. Not when it has two words or more and this person has a set of that exercise: "bench presses"
 * then asks for the bench press alone, so no other lift takes the place of an older set of it.
 */
export async function readExerciseSets(
  prisma: PrismaService,
  callerId: string,
  q: { exercise: string; from: string; to: string },
): Promise<ExerciseSetRow[]> {
  const named = (text: string): Prisma.ExerciseSetWhereInput => ({
    exercise_name: { contains: text, mode: 'insensitive' },
  });
  const same = await setsOfSameExercise(prisma, callerId, { name: q.exercise });
  const one = inSingular(q.exercise);
  const asTyped = one === q.exercise || (/[\s-]/.test(q.exercise) && same.some(holdsAnySaved));
  // Each key is written out: the gate on members' content (KT-2) refuses a read with a key it cannot name.
  const first: Prisma.ExerciseSetWhereInput = {
    exercise_name: { startsWith: one, mode: 'insensitive' },
  };
  const singular = asTyped ? [] : [first, named(` ${one}`), named(`-${one}`)];
  const asked = [named(q.exercise), ...singular, ...same];
  return prisma.exerciseSet.findMany({
    where: {
      ...(asked.length > 1 ? { OR: asked } : asked[0]),
      workout: { user_id: callerId, date: { gte: dateOnly(q.from), lte: dateOnly(q.to) } },
    },
    orderBy: [{ workout: { date: 'desc' } }, { workout: { created_at: 'desc' } }, { id: 'asc' }],
    take: EXERCISE_HISTORY_LIMITS.max_sessions + 1,
    select: {
      exercise_name: true,
      sets_completed: true,
      reps_per_set: true,
      weight_per_set: true,
      rpe: true,
      asked_unit: true,
      exercise_external_id: true,
      workout: { select: { date: true } },
    },
  });
}
