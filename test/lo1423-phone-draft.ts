// @ts-nocheck
import { rowOf } from '../src/workout/same-exercise';
import { unitOf } from '../src/workout-builder/plan-exercise-fields';
const NOTE_MAX = 500;
const restTrained = (seconds: any): number => seconds ?? 60;
const WAS_FIELDS = ['exercise_external_id', 'sets', 'reps_or_duration_seconds', 'unit', 'weight_lbs', 'rest_seconds', 'notes'] as const;
const exerciseById = (id: string): any => rowOf(id, undefined) ?? undefined;
type Was = any; type PlanDay = any; type PlanRow = any; type SaveBody = any; type SaveRow = any;
/**
 * PLAN-DAY-DRAFT-M: one day of one client's plan while the coach changes it. Plain functions: each takes a draft and
 * gives a new one, none writes into what it was given, and a step that changes nothing gives back the same draft.
 * Two comparisons, never to be mixed:
 *   - the request (saveBody) holds what differs from the day as READ: the server keeps a field that is left out;
 *   - the marks (wasOf, takenOut) hold what differs from the day as FIRST GIVEN: three edits read as one change.
 */

/** The server's limits. At SETS_MAX the page dims the plus. */
export const SETS_MAX = 100;
const ROWS_MAX = 200;

type Values = Required<Was>;
export interface DraftRow extends Values {
  key: string; // stays the same through every step: the name of this row in the list and of the open exercise
  from: number | null; // the number that was read (`order`); null for an exercise added in this draft
  superset_group_id: string | null; // set only while a neighbour has the same one, as the client's phone draws a superset
  alternatives: number;
  added: boolean; // not in the day as first given: added now, or in an earlier change
}
export interface PlanDraft {
  day: PlanDay; // as it was read
  rows: DraftRow[];
  note: string | null;
  made: number; // how many exercises were added so far; it names the next one
  before: PlanDraft | null; // the draft before the last step; null when there is no step to take back
}
/** Fields left out stay. In a superset `sets` is "Rounds" and goes to every exercise of it. */
export type RowChange = Omit<Was, 'exercise_external_id'>;
export type Way = 'up' | 'down';

const readOf = (day: PlanDay, row: DraftRow): PlanRow | undefined => day.exercises.find((r) => r.order === row.from);
const valuesOf = (r: PlanRow): Values => ({
  exercise_external_id: r.exercise_external_id, sets: r.sets, reps_or_duration_seconds: r.reps_or_duration_seconds, unit: unitOf(r),
  weight_lbs: r.weight_lbs ?? null, rest_seconds: r.rest_seconds ?? null, notes: r.notes ?? null,
});
const firstGiven = (read: PlanRow): Values => ({ ...valuesOf(read), ...read.was });
/** A note without the spaces around it; a blank one is none. */
const tidy = (note: string | null | undefined): string | null => note?.trim() || null;
/** Weight, note and swap choices belong to an exercise: the server keeps them for the one that was read, another one starts without. */
const keptOf = (read: PlanRow | undefined, exerciseId: string) => (read?.exercise_external_id === exerciseId
  ? { weight_lbs: read.weight_lbs ?? null, notes: read.notes ?? null, alternatives: read.alternatives ?? 0 }
  : { weight_lbs: null, notes: null, alternatives: 0 });
/**
 * What an exercise has when it comes in place of another. The one first given, swapped away in an earlier save, has its
 * first weight and note again: they are sent, because the server has dropped them. Its swap choices stay gone: the read
 * does not hold them, and the request has no field for them.
 */
function ownOf(read: PlanRow | undefined, exerciseId: string) {
  const kept = keptOf(read, exerciseId);
  const first = read && firstGiven(read);
  if (!first || exerciseId === read.exercise_external_id || exerciseId !== first.exercise_external_id) return kept;
  return { ...kept, weight_lbs: first.weight_lbs, notes: tidy(first.notes) };
}
const plain = (values: Values, field: keyof Values) => (field === 'notes' ? tidy(values.notes) : values[field]);
const differing = (a: Values, b: Values) => WAS_FIELDS.filter((f) => plain(a, f) !== plain(b, f));
const only = (values: Values, fields: ReadonlyArray<keyof Values>): Was => Object.fromEntries(fields.map((f) => [f, values[f]]));

/** Supersets as the client's phone and the server see them: neighbours with the same id. One left alone is a normal exercise. */
function grouped(day: PlanDay, rows: DraftRow[]): DraftRow[] {
  const ids = rows.map((r) => readOf(day, r)?.superset_group_id || null);
  return rows.map((r, i) => ({ ...r, superset_group_id: ids[i] === ids[i - 1] || ids[i] === ids[i + 1] ? ids[i] : null }));
}
/** The rows in blocks, for the letters A, B, C: a whole superset, or one normal exercise. */
export function blocksIn<T extends { superset_group_id: string | null }>(rows: readonly T[]): T[][] {
  const out: T[][] = [];
  for (const r of rows) {
    const last = out[out.length - 1];
    if (last && r.superset_group_id && last[0].superset_group_id === r.superset_group_id) last.push(r);
    else out.push([r]);
  }
  return out;
}
const blockOf = (draft: PlanDraft, key: string) => blocksIn(draft.rows).find((b) => b.some((r) => r.key === key)) ?? [];

/** One step on, or the same draft when nothing differs. */
function step(draft: PlanDraft, changed: DraftRow[], note = draft.note): PlanDraft {
  const rows = grouped(draft.day, changed);
  const same = note === draft.note && rows.length === draft.rows.length
    && rows.every((r, i) => r.key === draft.rows[i].key && differing(r, draft.rows[i]).length === 0);
  return same ? draft : { ...draft, rows, note, before: draft };
}

export function openDraft(day: PlanDay): PlanDraft {
  const rows = day.exercises.map((r, i): DraftRow => ({
    ...valuesOf(r), key: `read-${r.order}-${i}`, from: r.order, superset_group_id: null, alternatives: r.alternatives ?? 0, added: r.added === true,
  }));
  return { day, rows: grouped(day, rows), note: day.note ?? null, made: 0, before: null };
}
export const canStepBack = (draft: PlanDraft): boolean => draft.before !== null;
export const stepBack = (draft: PlanDraft): PlanDraft => draft.before ?? draft;

/** A whole number inside the server's limits; undefined when none was given. */
const whole = (n: number | null | undefined, low: number, high = Number.MAX_SAFE_INTEGER) =>
  (typeof n === 'number' && Number.isFinite(n) ? Math.min(high, Math.max(low, Math.round(n))) : undefined);
/** A note as the server keeps it: trimmed, empty is none, too long is not taken. The words that were read stay as they were read. */
function noteAs(text: string | null, read: string | null, now: string | null): string | null {
  const next = tidy(text);
  if (next === tidy(read)) return read;
  return next && next.length > NOTE_MAX ? now : next;
}
/** A rest trained like the one read, or first given, is that very one: 1:00 set by hand where none was given is no change. */
function restAs(rest: number | null, read: PlanRow | undefined): number | null {
  const known = read ? [valuesOf(read).rest_seconds, firstGiven(read).rest_seconds] : [];
  const same = known.filter((r) => restTrained(r) === restTrained(rest));
  return same.length ? same[0] : rest;
}
/** From 0 up, one digit after the point. The weight that was read stays as it was read. */
function weightAs(weight: number | null, read: number | null, now: number | null): number | null {
  if (weight === null || weight === read) return weight;
  return Number.isFinite(weight) ? Math.max(0, Math.round(weight * 10) / 10) : now;
}

export function changeRow(draft: PlanDraft, key: string, change: RowChange): PlanDraft {
  const row = draft.rows.find((r) => r.key === key);
  if (!row) return draft;
  const read = readOf(draft.day, row);
  const own = ownOf(read, row.exercise_external_id);
  const rest = change.rest_seconds === null ? null : whole(change.rest_seconds, 0);
  const next: DraftRow = {
    ...row,
    reps_or_duration_seconds: whole(change.reps_or_duration_seconds, 1) ?? row.reps_or_duration_seconds,
    unit: change.unit === undefined ? row.unit : unitOf(change),
    weight_lbs: change.weight_lbs === undefined ? row.weight_lbs : weightAs(change.weight_lbs, own.weight_lbs, row.weight_lbs),
    rest_seconds: rest === undefined ? row.rest_seconds : restAs(rest, read),
    notes: change.notes === undefined ? row.notes : noteAs(change.notes, own.notes, row.notes),
  };
  const sets = whole(change.sets, 1, SETS_MAX);
  const together = blockOf(draft, key);
  return step(draft, draft.rows.map((r) => ({ ...(r === row ? next : r), sets: sets !== undefined && together.includes(r) ? sets : r.sets })));
}
/** The number to show as "Rounds": the highest of the superset's rows, as on the client's page. Null outside a superset. */
export function roundsOf(draft: PlanDraft, key: string): number | null {
  const block = blockOf(draft, key);
  return block.length > 1 ? Math.max(...block.map((r) => r.sets)) : null;
}

/**
 * The id this row knows the picked exercise by: the search gives the app's list's own, and every plan from sign-up holds
 * older ones. `key` is the list's id of the exercise that was read; of the one first given the app looks it up itself.
 */
function knownAs(read: PlanRow | undefined, exerciseId: string): string {
  if (!read || read.key === exerciseId) return read?.exercise_external_id ?? exerciseId;
  const first = firstGiven(read).exercise_external_id;
  return exerciseById(first)?.id === exerciseId ? first : exerciseId;
}
/** Sets, count, unit, rest and superset stay. Weight and note come back with the exercise that was read, or first given (ownOf). */
export function swapRow(draft: PlanDraft, key: string, exerciseId: string): PlanDraft {
  const row = draft.rows.find((r) => r.key === key);
  const read = row && readOf(draft.day, row);
  const id = knownAs(read, exerciseId);
  if (!row || row.exercise_external_id === id) return draft;
  return step(draft, draft.rows.map((r) => (r === row ? { ...r, exercise_external_id: id, ...ownOf(read, id) } : r)));
}

export const canAdd = (draft: PlanDraft): boolean => draft.rows.length < ROWS_MAX;
/** At the end, with what the builder gives a new exercise. */
export function addRow(draft: PlanDraft, exerciseId: string): PlanDraft {
  if (!canAdd(draft)) return draft;
  const made = draft.made + 1;
  const row: DraftRow = {
    key: `new-${made}`, from: null, added: true, exercise_external_id: exerciseId, sets: 3, reps_or_duration_seconds: 10, unit: 'reps',
    weight_lbs: null, rest_seconds: 60, notes: null, superset_group_id: null, alternatives: 0,
  };
  return { ...step(draft, [...draft.rows, row]), made };
}

/** A workout needs one exercise. */
export const canRemove = (draft: PlanDraft): boolean => draft.rows.length > 1;
export const removeRow = (draft: PlanDraft, key: string): PlanDraft =>
  (canRemove(draft) ? step(draft, draft.rows.filter((r) => r.key !== key)) : draft);

/** One place on: inside a superset past the next row, at its edge the whole superset; past a neighbouring superset in one jump. */
export function moveIn<T extends { superset_group_id: string | null }>(rows: readonly T[], isIt: (row: T) => boolean, way: Way): T[] {
  const blocks = blocksIn(rows);
  const at = blocks.findIndex((b) => b.some(isIt));
  if (at < 0) return [...rows];
  const block = blocks[at];
  const inside = block.findIndex(isIt);
  const by = way === 'up' ? -1 : 1;
  if (block[inside + by]) [block[inside], block[inside + by]] = [block[inside + by], block[inside]];
  else if (blocks[at + by]) [blocks[at], blocks[at + by]] = [blocks[at + by], block];
  return blocks.flat();
}
export const moveRow = (draft: PlanDraft, key: string, way: Way): PlanDraft => step(draft, moveIn(draft.rows, (r) => r.key === key, way));
export const canMove = (draft: PlanDraft, key: string, way: Way): boolean => moveRow(draft, key, way) !== draft;

/** The day's note, above the workout. */
export const setNote = (draft: PlanDraft, text: string | null): PlanDraft =>
  step(draft, draft.rows, noteAs(text, draft.day.note ?? null, draft.note));

/** What this exercise was when the day was first given; null when it is the same, or was added since (`row.added`). */
export function wasOf(draft: PlanDraft, row: DraftRow): Was | null {
  const read = readOf(draft.day, row);
  if (!read || row.added) return null;
  const first = firstGiven(read);
  const fields = differing(row, first);
  return fields.length ? only(first, fields) : null;
}
/**
 * The exercises of the day as first given that are gone, in an earlier change or in this draft: all of them, as the
 * server counts `removed`. What the lines name is less: not one that still stands on the day (coachTakenOutLine).
 */
export function takenOut(draft: PlanDraft): string[] {
  const gone = draft.day.exercises.filter((r) => !r.added && !draft.rows.some((d) => d.from === r.order));
  return [...(draft.day.removed ?? []), ...gone.map((r) => firstGiven(r).exercise_external_id)];
}

function rowToSend(day: PlanDay, row: DraftRow): SaveRow {
  const read = readOf(day, row);
  if (!read) return only(row, WAS_FIELDS.filter((f) => row[f] !== null));
  const { weight_lbs, notes } = keptOf(read, row.exercise_external_id);
  return { from: read.order, ...only(row, differing(row, { ...valuesOf(read), weight_lbs, notes })) };
}
/** The request, or null when it would change nothing. For a new note alone the exercises are left out: they keep their numbers. */
export function saveBody({ day, rows, note }: PlanDraft): SaveBody | null {
  const exercises = rows.map((r) => rowToSend(day, r));
  const sameRows = rows.length === day.exercises.length
    && exercises.every((r, i) => r.from === day.exercises[i].order && Object.keys(r).length === 1);
  const sameNote = note === (day.note ?? null);
  if (sameRows && sameNote) return null;
  return { version: day.version, ...(sameRows ? {} : { exercises }), ...(sameNote ? {} : { note }) };
}
export const isChanged = (draft: PlanDraft): boolean => saveBody(draft) !== null;
