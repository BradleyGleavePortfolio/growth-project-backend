/**
 * PLAN-DAYS: what a coach changed on one client's planned day, kept beside the frozen exercises in
 * ClientWorkoutAssignmentSnapshot.coach_edits_json (null: nothing). Plain functions without a database.
 *
 * An exercise's number (`order`) says which version of the day it belongs to: a change of the exercises gives ALL of
 * them new ones and none is used again. A logged set, a set count from Roman or the phone's own copy of the day finds
 * its exercise by that number, so it never lands on another one.
 */
import { createHash } from 'node:crypto';
import { Logger } from '@nestjs/common';
import { z } from 'zod';
import { rowOf } from '../workout/same-exercise';
import {
  alternativesOf,
  type AssignmentExerciseRow,
  parseAssignmentRows,
  unitOf,
} from './plan-exercise-fields';
import type { PlanDayRowDto } from './plan-days.dto';
// Its type only: the push worker loads this file (held-push-source.ts), and the service needs the notices first.
import type { RomanAdjustedSet } from './workout-builder.service';

/** Versions kept; when full the second oldest goes, so the day before any change always stays. */
export const PLAN_DAY_VERSIONS_MAX = 30;

const logger = new Logger('PlanDayEdits');

/** Every stored row can be read and has a number of its own. If not, the day is shown but not changed. */
export function isWhole(stored: unknown, rows: readonly AssignmentExerciseRow[]): boolean {
  return Array.isArray(stored) && stored.length === rows.length && ownNumbers(rows);
}
/** A logged set keeps the number in 32 bits (ExerciseSet.plan_order); below this end there is room for more changes. */
const NUMBERS_END = 2_000_000_000;
const ownNumbers = (rows: readonly AssignmentExerciseRow[]): boolean =>
  new Set(rows.map((r) => r.order)).size === rows.length &&
  rows.every((r) => Number.isInteger(r.order) && r.order < NUMBERS_END);

const ROWS = z.array(z.unknown()).transform((stored, ctx) => {
  const rows = parseAssignmentRows(stored);
  if (!isWhole(stored, rows)) ctx.addIssue({ code: 'custom', message: 'rows' });
  return rows;
});
const TEXT = z.string().nullable();
const CHANGE = { change_id: z.string(), by: z.string(), at: z.string() };
/** PLAN-DAYS-MOVE-BE: the day's newest move by a coach, and every day that went with it. */
const MOVED = z.object({ ...CHANGE, from: z.string(), to: z.string(), ids: z.array(z.string()) });
const EDITS = z.object({
  /** The next free exercise number; it never goes down. */
  next: z.int(),
  /** The day as first given: before any change by a coach and before Roman's set counts. */
  first: ROWS,
  /**
   * Number to number in `first`, for each exercise that stands now or in a version kept. A number
   * that is itself in `first` has no entry; one that is in neither is an exercise the coach added.
   */
  origins: z.record(z.string(), z.int()),
  /** What stood BEFORE each change of the exercises, oldest first, with the change that ended it (null: a finish did). */
  versions: z.array(
    z.object({ change_id: TEXT, by: TEXT, at: TEXT, rows: ROWS, note: TEXT, note_by: TEXT }),
  ),
  /**
   * The latest save of any kind: the version right after it, whether it changed the exercises, the note before it, and
   * who wrote that one where the note alone was changed (else the version kept says it).
   */
  last: z
    .object({
      ...{ ...CHANGE, version: z.string(), exercises: z.boolean(), note_before: TEXT },
      note_by_before: TEXT.optional(),
    })
    .nullable(),
  /** Who wrote the note that stands. */
  note_by: TEXT,
  /** The client finished an earlier version, and the day shows that one. */
  kept_earlier: z.boolean(),
  /** Not an edit: a column may hold this part alone (hasEdits), and each write of the edits keeps it (writeDays). */
  moved: MOVED.optional(),
});
export type PlanDayEdits = z.infer<typeof EDITS>;

/** Whether the column holds more than a move, which leaves the day itself as it was. */
export const hasEdits = (column: unknown): boolean =>
  column !== null && column !== undefined && Object.keys(column).join() !== 'moved';

/** What a read of the day's copy takes for touchedByCoach. */
export const COACH_TOUCH = { coach_edits_json: true } as const;
/** Whether the coach did anything to the day by hand, a move alone too: nobody else may then give it another date. */
export const touchedByCoach = (copy: { coach_edits_json: unknown } | null): boolean =>
  (copy?.coach_edits_json ?? null) !== null;

/** The newest move of the day; null: none. */
export const moveOf = (column: unknown): z.infer<typeof MOVED> | null =>
  z.object({ moved: MOVED }).safeParse(column).data?.moved ?? null;

/** The column as stored. One that cannot be read counts as "no edits known"; the log names the day, never its words. */
export function readEdits(column: unknown, assignmentId: string): PlanDayEdits | null {
  if (!hasEdits(column)) return null;
  const read = EDITS.safeParse(column);
  if (read.success) return read.data;
  logger.warn(`coach edits of assignment ${assignmentId} cannot be read: no edits known`);
  return null;
}

/** The exercise in our own list, so an old and a new id of one exercise are one; an id the list does not know is itself. */
export const keyOf = (exerciseId: string): string => rowOf(exerciseId, undefined)?.id ?? exerciseId;

/** The day as first given. Before a coach's first change: the rows with Roman's approved set counts taken back. */
export function firstGiven(
  rows: readonly AssignmentExerciseRow[],
  edits: PlanDayEdits | null,
  roman: readonly RomanAdjustedSet[],
): AssignmentExerciseRow[] {
  if (edits) return edits.first;
  const before = new Map(roman.map((r) => [r.order, r.sets_before]));
  return rows.map((r) => ({ ...r, sets: before.get(r.order) ?? r.sets }));
}
const originOf = (edits: PlanDayEdits | null, order: number): number =>
  edits?.origins[order] ?? order;
/** The exercise with this number as the day was first given it; none when it was added, or when no coach changed the day. */
export const givenAs = (
  edits: PlanDayEdits | null,
  order: number,
): AssignmentExerciseRow | undefined =>
  edits?.first.find((r) => r.order === originOf(edits, order));

const WAS_FIELDS = [
  'exercise_external_id',
  'sets',
  'reps_or_duration_seconds',
  'unit',
  'weight_lbs',
  'rest_seconds',
  'notes',
] as const;
export type Was = Partial<Pick<AssignmentExerciseRow, (typeof WAS_FIELDS)[number]>>;
export interface RowChange {
  /** The fields that differ from the day as first given, with their values then. */
  was: Was | null;
  /** Not in the day as first given. */
  added: boolean;
}

/** An exercise is compared by its key, a note without the spaces around it (a blank one is none). */
export function compared(
  row: Omit<AssignmentExerciseRow, 'order'>,
  field: (typeof WAS_FIELDS)[number],
): unknown {
  if (field === 'exercise_external_id') return keyOf(row.exercise_external_id);
  return field === 'notes' ? row.notes?.trim() || null : row[field];
}

/**
 * What the coach sees changed, always against the day as first given: three changes read as one, and a number
 * back where it began reads as none. `removed`: each exercise of that day no row comes from. Damaged rows get no marks.
 */
export function changesOf(
  rows: readonly AssignmentExerciseRow[],
  edits: PlanDayEdits | null,
  roman: readonly RomanAdjustedSet[],
): { rows: RowChange[]; removed: string[] } {
  if (!ownNumbers(rows))
    return { rows: rows.map(() => ({ was: null, added: false })), removed: [] };
  const first = new Map(firstGiven(rows, edits, roman).map((r) => [r.order, r]));
  const gone = new Map(first);
  const changes = rows.map((row): RowChange => {
    const origin = originOf(edits, row.order);
    const then = first.get(origin);
    gone.delete(origin);
    if (!then) return { was: null, added: true };
    const differ = WAS_FIELDS.filter((f) => compared(row, f) !== compared(then, f));
    return {
      was: differ.length ? Object.fromEntries(differ.map((f) => [f, then[f]])) : null,
      added: false,
    };
  });
  return { rows: changes, removed: [...gone.values()].map((r) => r.exercise_external_id) };
}

export interface CoachChanges {
  /** Whose change gave the exercises that stand; null when the coach changed none. */
  by: string | null;
  note_by: string | null;
  rows: Array<{ order: number; added: true } | { order: number; was: Was; reason?: string }>;
  removed: string[];
}

/**
 * What a client is told of the coach's changes on a day: only what differs from the day as first given, Roman's part
 * too. Null: nothing. A set count of Roman keeps its reason while it is the latest one for the exercise and stands.
 */
export function coachChanges(
  rows: readonly AssignmentExerciseRow[],
  edits: PlanDayEdits | null,
  roman: readonly RomanAdjustedSet[],
): CoachChanges | null {
  if (!edits) return null;
  const changes = changesOf(rows, edits, roman);
  const told = rows.flatMap(({ order, sets }, i): CoachChanges['rows'] => {
    const { was, added } = changes.rows[i];
    if (added) return [{ order, added }];
    if (!was) return [];
    const same = (r: RomanAdjustedSet) => originOf(edits, r.order) === originOf(edits, order);
    const [latest] = roman.filter((r) => r.order <= order && same(r)).reverse();
    const reason = latest?.sets === sets ? latest.client_reason : null;
    return [{ order, was, ...(reason ? { reason } : {}) }];
  });
  const { note_by, versions } = edits;
  if (!told.length && !changes.removed.length && !note_by) return null;
  // Of an earlier version, kept at the finish: the change before it, not the latest one.
  const at = versions.findIndex((v) => v.rows.some((r) => r.order === rows[0]?.order));
  const [change] = (at < 0 ? versions : versions.slice(0, at)).slice(-1);
  return { by: change?.by ?? null, note_by, rows: told, removed: changes.removed };
}

/**
 * The version of a day: a save names the one it was made on. Over every field of the exercises and the day's note.
 * fingerprintAssignmentRows, which Roman's waiting proposals hold, leaves some fields out and stays as it is.
 */
export function versionText(rows: readonly AssignmentExerciseRow[], note: string | null): string {
  const canon = [...rows]
    .sort((a, b) => a.order - b.order)
    .map((r) => [
      r.order,
      r.exercise_external_id,
      r.sets,
      r.reps_or_duration_seconds,
      unitOf(r),
      r.weight_lbs,
      r.rest_seconds,
      r.superset_group_id,
      r.notes,
      alternativesOf(r) ?? [],
    ]);
  return createHash('sha256')
    .update(JSON.stringify([canon, note]))
    .digest('hex');
}

/**
 * PLAN-DAYS-TELL-BE: the day as the client reads it, to tell whether it is still the same one: the exercises in order
 * and the note, without the numbers, as a day that is put back has new ones (versionText holds them, so it cannot say),
 * and without a superset of one, which the phone draws as a normal exercise and the first save makes one.
 */
export function dayText(
  rows: readonly Omit<AssignmentExerciseRow, 'order'>[],
  note: string | null,
): string {
  const read = aloneIsNormal(rows).map((r) => [
    ...WAS_FIELDS.map((f) => compared(r, f)),
    r.superset_group_id,
    alternativesOf(r) ?? [],
  ]);
  return createHash('sha256')
    .update(JSON.stringify([read, note?.trim() || null]))
    .digest('hex');
}

export interface PlanDayState {
  rows: AssignmentExerciseRow[];
  note: string | null;
  edits: PlanDayEdits | null;
  roman: readonly RomanAdjustedSet[];
}
/** A row of the coach's new list, with the number it came from; null for an added exercise. */
export type PlacedRow = Omit<AssignmentExerciseRow, 'order'> & { from: number | null };

/** What an added exercise has of what the request leaves out; the first four always come with it (PlanDayRowDto). */
const ADDED = {
  ...{ exercise_external_id: '', sets: 1, reps_or_duration_seconds: 1, unit: 'reps' as const },
  ...{ weight_lbs: null, rest_seconds: null, superset_group_id: null, notes: null },
  alternative_external_ids: [],
};

/**
 * The coach's list put on the rows that stand: a field left out keeps its value. With another exercise in a row's
 * place the weight, the note and the swap choices go, as they were those of the old one; the unit is the row's, never
 * read from a note. Null when the list names a number that does not stand.
 */
export function placedRows(
  standing: readonly AssignmentExerciseRow[],
  list: readonly PlanDayRowDto[],
): PlacedRow[] | null {
  const byNumber = new Map(standing.map(({ order, ...row }) => [order, row]));
  const rows = list.map(({ from = null, ...sent }): PlacedRow | null => {
    const old = from === null ? ADDED : byNumber.get(from);
    if (!old) return null;
    const id = sent.exercise_external_id ?? old.exercise_external_id;
    const swapped = keyOf(id) !== keyOf(old.exercise_external_id);
    const gone = swapped ? { weight_lbs: null, notes: null, alternative_external_ids: [] } : {};
    return { ...old, ...gone, ...sent, from };
  });
  return rows.every((r) => r !== null) ? rows : null;
}

/** Whether the list leaves every exercise as and where it stands. */
export const leavesAll = (
  standing: readonly AssignmentExerciseRow[],
  list: readonly PlacedRow[],
): boolean =>
  list.length === standing.length &&
  standing.every(
    (r, i) =>
      list[i].from === r.order && WAS_FIELDS.every((f) => compared(r, f) === compared(list[i], f)),
  );

/** An exercise without a neighbour in its superset is a normal one, as the phone draws it. */
export const aloneIsNormal = <R extends Pick<PlacedRow, 'superset_group_id'>>(
  list: readonly R[],
): R[] =>
  list.map((r, i) => {
    const group = r.superset_group_id;
    const together = [list[i - 1], list[i + 1]].some((next) => next?.superset_group_id === group);
    return { ...r, superset_group_id: together ? group : null };
  });

const nextNumber = ({ rows, edits }: PlanDayState): number =>
  Math.max(edits?.next ?? 0, ...rows.map((r) => r.order + 1));

/** One save: its key, who, when, and the day's note after it. */
export interface PlanDayChange {
  id: string;
  by: string;
  at: string;
  note: string | null;
  /** Who wrote that note, when it is one of before (takenBack). */
  note_by?: string | null;
}
/** Who wrote the note that stands after the change. */
const noteBy = ({ note, edits }: PlanDayState, change: PlanDayChange): string | null => {
  if (change.note_by !== undefined) return change.note_by;
  if (change.note === note) return edits?.note_by ?? null;
  return change.note ? change.by : null;
};

/** The new column after a change of the day's note alone: the exercises keep their numbers. */
export function withNewNote(day: PlanDayState, change: PlanDayChange): PlanDayEdits {
  const { rows, note, edits, roman } = day;
  return {
    next: nextNumber(day),
    first: firstGiven(rows, edits, roman),
    origins: edits?.origins ?? {},
    versions: edits?.versions ?? [],
    last: {
      ...{ change_id: change.id, by: change.by, at: change.at },
      ...{ version: versionText(rows, change.note), exercises: false, note_before: note },
      note_by_before: edits?.note_by ?? null,
    },
    note_by: noteBy(day, change),
    kept_earlier: edits?.kept_earlier ?? false,
  };
}

/** Whether this key saved the day before: a second tap, or an answer that never arrived. */
export const isKnownKey = (edits: PlanDayEdits | null, key: string): boolean =>
  edits !== null && [edits.last, ...edits.versions].some((c) => c?.change_id === key);

/**
 * One change of the exercises: the new rows, all with new numbers in the coach's order, and the new column. A row keeps
 * its origin through any number of changes, also when the coach put another exercise in its place. Null, and nothing
 * may be written, when the day's rows share a number or the list names a number twice or one that is not in `named`: the
 * rows that stand, or those of a kept version the day goes back to.
 */
export function withNewNumbers(
  day: PlanDayState,
  list: readonly PlacedRow[],
  change: PlanDayChange,
  named: readonly AssignmentExerciseRow[] = day.rows,
): { rows: AssignmentExerciseRow[]; edits: PlanDayEdits } | null {
  const { rows: standing, note, edits, roman } = day;
  const numbers = new Set(named.map((r) => r.order));
  const from = list.flatMap((r) => r.from ?? []);
  if (!ownNumbers(standing) || new Set(from).size !== from.length) return null;
  if (from.some((n) => !numbers.has(n))) return null;

  const start = nextNumber(day);
  const rows = list.map(({ from: _from, ...row }, i) => ({ ...row, order: start + i }));
  const by = { change_id: change.id, by: change.by, at: change.at };
  const note_by = edits?.note_by ?? null;
  const versions = [...(edits?.versions ?? []), { ...by, rows: standing, note, note_by }];
  if (versions.length > PLAN_DAY_VERSIONS_MAX) versions.splice(1, 1);

  const first = firstGiven(standing, edits, roman);
  const given = new Set(first.map((r) => r.order));
  const origins = new Map(Object.entries(edits?.origins ?? {}));
  list.forEach((r, i) => {
    const origin = r.from === null ? null : originOf(edits, r.from);
    if (origin !== null && given.has(origin)) origins.set(String(start + i), origin);
  });
  const kept = new Set([rows, ...versions.map((v) => v.rows)].flat().map((r) => String(r.order)));
  return {
    rows,
    edits: {
      next: start + rows.length,
      first,
      origins: Object.fromEntries([...origins].filter(([n]) => kept.has(n))),
      versions,
      last: { ...by, version: versionText(rows, change.note), exercises: true, note_before: note },
      note_by: noteBy(day, change),
      kept_earlier: false,
    },
  };
}

/**
 * PLAN-DAYS-MOVE-BE: a saved workout with the coach's list for it (none: as it is) and note, as the first state of a new
 * day: the client never had another one, so no version stands before it, nothing reads as changed and nothing can be
 * taken back. The column then says that the day is not the workout itself, and who wrote the note; null: it is.
 */
export function firstState(
  { rows, note }: Pick<PlanDayState, 'rows' | 'note'>,
  list: readonly PlacedRow[] | undefined,
  change: PlanDayChange,
): { rows: AssignmentExerciseRow[]; edits: PlanDayEdits | null } | null {
  const day = { rows, note, edits: null, roman: [] };
  const changed = list !== undefined && !leavesAll(rows, list);
  if (!changed && change.note === note) return { rows, edits: null };
  const next = changed
    ? withNewNumbers(day, aloneIsNormal(list), change)
    : { rows, edits: withNewNote(day, change) };
  const none = { origins: {}, versions: [], last: null };
  return next && { rows: next.rows, edits: { ...next.edits, first: next.rows, ...none } };
}

/**
 * PLAN-DAYS-UNDO-BE: the day with its latest change taken back, as one more save: the exercises (with new numbers, so a
 * client who started in between is still recognised) or the note alone, with its writer, as they were before `changeId`.
 * Null, and the day stays, when that is not its latest change or what stands is not what it left: a later save, a note
 * written elsewhere, a set count of Roman.
 */
export function takenBack(
  day: PlanDayState,
  changeId: string,
  by: Pick<PlanDayChange, 'id' | 'by' | 'at'>,
): { rows: AssignmentExerciseRow[]; note: string | null; edits: PlanDayEdits } | null {
  const { rows, note: stands, edits } = day;
  if (!edits?.last || edits.last.change_id !== changeId) return null;
  const { last, versions } = edits;
  if (last.version !== versionText(rows, stands)) return null;
  if (!last.exercises) {
    const { note_before: note, note_by_before: note_by = null } = last;
    return { rows, note, edits: withNewNote(day, { ...by, note, note_by }) };
  }
  const before = versions.find((v) => v.change_id === changeId);
  if (!before) return null;
  const { note, note_by } = before;
  const list = before.rows.map(({ order: from, ...row }) => ({ ...row, from }));
  const back = withNewNumbers(day, list, { ...by, note, note_by }, before.rows);
  return back && { ...back, note };
}
