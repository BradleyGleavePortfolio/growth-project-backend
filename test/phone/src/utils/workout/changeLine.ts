// @ts-nocheck
/**
 * PLAN-DAY-DRAFT-M: the words for an exercise the coach changed on one client's day, shown and read aloud. The coach
 * reads "Changed for Jordan · was 3 × 10", the client "Changed by Sam · was 3 × 10"; "was" is the day as first given.
 * One line says one thing, the first that holds: another exercise; sets, count or unit; the weight; the rest; else only
 * whose change it is. The client's pages use it too, so it stands here: no React, no import from a screen.
 */
import { atStart, YOUR_COACH } from '../userName';
import { unitOf, type ExerciseUnit } from './exerciseUnit';

/** What an exercise was before. A field the server sends beside these is ignored. */
export interface Was {
  exercise_external_id?: string; sets?: number; reps_or_duration_seconds?: number; unit?: ExerciseUnit;
  weight_lbs?: number | null; rest_seconds?: number | null; notes?: string | null;
}
export const WAS_FIELDS = ['exercise_external_id', 'sets', 'reps_or_duration_seconds', 'unit', 'weight_lbs', 'rest_seconds', 'notes'] as const;
/** The mark on one exercise, as the server sends it. */
export interface Change { was?: Was | null; added?: boolean }
export interface Words { shown: string; spoken: string }
/** An exercise's name, or nothing while it is not known: never a stand-in such as "Exercise". */
export type NameOf = (exerciseId: string) => string | null | undefined;
type Maybe<T> = T | null | undefined;
type Row = Pick<Required<Was>, 'sets' | 'reps_or_duration_seconds'>
  & { exercise_external_id?: string; unit?: unknown; weight_lbs?: number | null; rest_seconds?: number | null };

const both = (text: string): Words => ({ shown: text, spoken: text });
const many = (n: number, one: string) => `${n} ${one}${n === 1 ? '' : 's'}`;

/** The rest an exercise is trained with: none given is 60 seconds (buildActiveWorkout fills it in), only 0 is no rest. */
export const restTrained = (seconds: Maybe<number>): number => seconds ?? 60;
/** "rest 2:00", or "no rest". */
export function restWords(seconds: Maybe<number>): string {
  const s = restTrained(seconds);
  return s === 0 ? 'no rest' : `rest ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
/** The same read aloud: "rest 1 minute 30 seconds". */
export function restSpoken(seconds: Maybe<number>): string {
  const s = restTrained(seconds);
  if (s === 0) return 'no rest';
  return `rest${s >= 60 ? ` ${many(Math.floor(s / 60), 'minute')}` : ''}${s % 60 ? ` ${many(s % 60, 'second')}` : ''}`;
}

/** Sets and count as they stand: "3 × 10", "3 × 60 sec"; read aloud "3 sets of 10". `named` says "10 reps" too. */
export function setsWords({ sets, reps_or_duration_seconds: count, unit }: Pick<Row, 'sets' | 'reps_or_duration_seconds' | 'unit'>, named = false): Words {
  const timed = unitOf({ unit }) === 'seconds';
  const reps = named ? many(count, 'rep') : count;
  return { shown: `${sets} × ${timed ? `${count} sec` : reps}`, spoken: `${many(sets, 'set')} of ${timed ? many(count, 'second') : reps}` };
}
/** A weight as it stands: "185 lb", read aloud "185 pounds". 0 is body weight: for a reader neither 0 nor none is a weight. */
export const weightWords = (lb: Maybe<number>): Words => (lb ? { shown: `${lb} lb`, spoken: many(lb, 'pound') } : both('no weight'));

const wasWords = ({ shown, spoken }: Words): Words => ({ shown: `was ${shown}`, spoken: `was ${spoken}` });
/** What the exercise was, without the person: "was 3 × 10". Empty when there is nothing to say after the name. */
export function changeWords(row: Row, was: Maybe<Was>, nameOf: NameOf): Words {
  const old = was ?? {};
  if (old.exercise_external_id !== undefined) {
    const name = nameOf(old.exercise_external_id);
    // One exercise can have two ids: a plan from sign-up holds an older one. With the same name it is not another exercise.
    if (!name || !row.exercise_external_id || name !== nameOf(row.exercise_external_id)) return both(name ? `was ${name}` : '');
  }
  if (old.sets !== undefined || old.reps_or_duration_seconds !== undefined || old.unit !== undefined) {
    const newUnit = old.unit !== undefined;
    const before = {
      sets: old.sets ?? row.sets, reps_or_duration_seconds: old.reps_or_duration_seconds ?? row.reps_or_duration_seconds, unit: newUnit ? old.unit : row.unit,
    };
    return wasWords(setsWords(before, newUnit)); // "reps" is said only when the unit itself changed
  }
  // From none to 0, or back, there is nothing to say.
  if (old.weight_lbs !== undefined && (old.weight_lbs || row.weight_lbs)) return wasWords(weightWords(old.weight_lbs));
  if (old.rest_seconds !== undefined && restTrained(old.rest_seconds) !== restTrained(row.rest_seconds)) {
    return wasWords({ shown: restWords(old.rest_seconds), spoken: restSpoken(old.rest_seconds) });
  }
  return both('');
}

const isMark = (was: Maybe<Was>): was is Was => WAS_FIELDS.some((f) => was?.[f] !== undefined);
const line = (who: string, { shown, spoken }: Words): Words =>
  shown ? { shown: `${who} · ${shown}`, spoken: `Changed, ${spoken}` } : both(who);

/** The coach's line for one exercise; null when it is as first given. */
export function coachLine(row: Row, { was, added }: Change, clientFirst: Maybe<string>, nameOf: NameOf): Words | null {
  const who = clientFirst || 'your client';
  if (added) return both(`Added for ${who}`);
  return isMark(was) ? line(`Changed for ${who}`, changeWords(row, was, nameOf)) : null;
}
/** The client's line. Sets alone keep the words the client knows, "3 sets, was 4" (TRAIN_COPY.changed). */
export function clientLine(row: Row, { was, added }: Change, coachFirst: Maybe<string>, nameOf: NameOf): Words | null {
  const who = coachFirst || YOUR_COACH;
  if (added) return both(`Added by ${who}`);
  if (!isMark(was)) return null;
  const words = changeWords(row, was, nameOf);
  const setsAlone = was.sets !== undefined && (was.exercise_external_id ?? was.reps_or_duration_seconds ?? was.unit) === undefined;
  return line(`Changed by ${who}`, setsAlone ? { ...words, shown: `${many(row.sets, 'set')}, was ${was.sets}` } : words);
}

/**
 * Each name once; one that is not known is left away, and so is one that an exercise on the day has now (`standing`):
 * one of two rows of Back squat is gone, or it was added again, and a reader still sees Back squat in the list. By name,
 * because one exercise can have two ids. No line when there is nothing to name.
 */
function goneNames(exerciseIds: readonly string[], nameOf: NameOf, standing: readonly string[]): string[] {
  const still = new Set(standing.map((id) => nameOf(id)));
  return [...new Set(exerciseIds.flatMap((id) => nameOf(id) || []))].filter((name) => !still.has(name));
}
/** "Taken out: Walking lunge, Calf raise". `standing`: the ids of all exercises on the day now. */
export function coachTakenOutLine(exerciseIds: readonly string[], nameOf: NameOf, standing: readonly string[]): string | null {
  const names = goneNames(exerciseIds, nameOf, standing);
  return names.length ? `Taken out: ${names.join(', ')}` : null;
}
/** "Sam took out Walking lunge and Calf raise." `standing` as above. */
export function clientTakenOutLine(
  exerciseIds: readonly string[], coachFirst: Maybe<string>, nameOf: NameOf, standing: readonly string[],
): string | null {
  const names = goneNames(exerciseIds, nameOf, standing);
  const last = names.pop();
  return last ? `${atStart(coachFirst || YOUR_COACH)} took out ${names.length ? `${names.join(', ')} and ` : ''}${last}.` : null;
}
