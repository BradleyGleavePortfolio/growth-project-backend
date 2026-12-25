// @ts-nocheck
/**
 * workoutBuilderAutosaveDiff — turn the coach workout-builder working copy
 * (plan meta + the ordered DraftExerciseRow[]) into the ordered AutosaveOp[]
 * the MWB-3 backend applies (MWB-4, MASTER_WORKOUT_BUILDER_SPEC.md §6.3).
 *
 * This is the `diff` the screen hands to useAutosave. Keeping it a pure,
 * dependency-free function (no React, no network) makes the op-derivation
 * directly unit-testable without mounting the screen — the place a subtle
 * "we sent the wrong op" bug would otherwise hide.
 *
 * Op model (mirrors the backend discriminatedUnion('op', …)):
 *   - A row the server already knows (has a server `row_id`, a uuid) whose
 *     fields changed  -> upsert_exercise WITH row_id.
 *   - A row with no server id yet (just added on-device)        -> upsert_exercise
 *     WITHOUT row_id (the server inserts + assigns one; the screen adopts the
 *     id on the next refetch).
 *   - A row the coach took out (`removed` names it)              -> remove_exercise
 *     (needs the server row_id; a never-saved row that is added-then-removed
 *     produces no op at all). A row that is only missing from the next copy, as
 *     on a page whose plan has not loaded, produces none.
 *   - The live order changed                                     -> reorder over the
 *     surviving server row_ids, once every row has one.
 *   - Plan name / type changed                                   -> plan_meta.
 *
 * Ordering matters: meta first, then upserts (so a row exists before a reorder
 * references it), then removes, then a single trailing reorder. The backend
 * applies ops in array order, so this keeps every row_id a reorder names live
 * at the moment it runs.
 *
 * Why a diff and not "replace all": the autosave endpoint is op-based and
 * optimistic-lock-guarded; sending the minimal delta keeps each batch small
 * (well under the 200-op / 64 KB caps) and lets the backend's revision log read
 * as real edit history rather than a churn of full snapshots. The existing
 * explicit-Save PUT replace-all path stays as the big-save fallback (the screen
 * keeps it), so this never has to express a wholesale plan rewrite.
 */

import type {
  AutosaveOp,
  AutosaveUpsertExerciseRow,
} from '../../api/workoutAutosaveApi';
import type { WorkoutType } from '../../api/workoutBuilderApi';
import { unitField, unitOf, type ExerciseUnit } from './exerciseUnit';

/**
 * The screen's per-row working copy. `rowId` is the server-assigned uuid for a
 * row the backend already persisted (absent for a row added on-device this
 * session). `weightLbs` / `supersetGroupId` are carried so a future control can
 * set them without changing this contract; today the screen leaves them at
 * their server value (or null for a new row).
 */
export interface AutosaveDraftRow {
  /** Server row uuid, or undefined for an unsaved (just-added) row. */
  rowId?: string;
  /** ROW-NOTE-M: the row's own name on this phone (its clientId), which outlives every rowId. Never sent. */
  key?: string;
  exerciseExternalId: string;
  sets: number;
  repsOrDurationSeconds: number;
  /** TIMED-SETS-M: the row's unit when the server or the coach named one. */
  unit?: ExerciseUnit;
  restSeconds: number | null;
  weightLbs: number | null;
  supersetGroupId: string | null;
  notes: string | null;
  /** ROW-NOTE-M: the old first word of the note, kept while the coach has written nothing after it. Never sent by itself. */
  noteMarker?: string;
}

/** Plan-level meta the autosave diff can carry. */
export interface AutosaveDraftMeta {
  name: string;
  type: WorkoutType;
}

/** The full working copy the screen owns and hands to useAutosave. */
export interface WorkoutBuilderWorkingCopy {
  meta: AutosaveDraftMeta;
  rows: AutosaveDraftRow[];
  /** ROW-NOTE-M: the keys of the rows the coach took out. Only these are ever removed on the server. */
  removed?: string[];
}

/** Build the strict-schema row payload from a working-copy row. */
function toRowPayload(
  row: AutosaveDraftRow,
  order: number,
): AutosaveUpsertExerciseRow {
  const payload: AutosaveUpsertExerciseRow = {
    exercise_external_id: row.exerciseExternalId,
    order,
    sets: row.sets,
    reps_or_duration_seconds: row.repsOrDurationSeconds,
    // A row with no known unit sends none: the server keeps the row's unit.
    ...unitField(row.unit),
    weight_lbs: row.weightLbs,
    rest_seconds: row.restSeconds,
    superset_group_id: row.supersetGroupId,
    notes: row.notes,
  };
  return payload;
}

/** True when two saved rows differ in any field the backend persists. */
function rowFieldsDiffer(a: AutosaveDraftRow, b: AutosaveDraftRow): boolean {
  return (
    a.exerciseExternalId !== b.exerciseExternalId ||
    a.sets !== b.sets ||
    a.repsOrDurationSeconds !== b.repsOrDurationSeconds ||
    unitOf(a) !== unitOf(b) ||
    a.restSeconds !== b.restSeconds ||
    a.weightLbs !== b.weightLbs ||
    a.supersetGroupId !== b.supersetGroupId ||
    a.notes !== b.notes
  );
}

/**
 * ROW-NOTE-M: every save gives every row of the plan a new id on the server and archives the old one, so an id the phone
 * read before a save names nothing after it. `next` with the ids `prev` (the last copy read) holds: the same row by its
 * key, or by an id that is still there; and a row whose id is gone takes the first free row of the same exercise.
 */
function withLiveIds(prev: AutosaveDraftRow[], next: AutosaveDraftRow[]): AutosaveDraftRow[] {
  const free = new Set(prev.flatMap((r) => (r.rowId ? [r.rowId] : [])));
  const idOfKey = new Map(prev.flatMap((r) => (r.key && r.rowId ? [[r.key, r.rowId] as const] : [])));
  const known = next.map((r) => {
    const id = (r.key && idOfKey.get(r.key)) ?? r.rowId;
    return id && free.delete(id) ? { ...r, rowId: id } : null;
  });
  return next.map((r, i) => {
    if (known[i] || !r.rowId) return known[i] ?? r;
    const same = prev.find((p) => p.rowId && free.has(p.rowId) && p.exerciseExternalId === r.exerciseExternalId);
    if (!same?.rowId) return r;
    free.delete(same.rowId);
    return { ...r, rowId: same.rowId };
  });
}

/**
 * ROW-NOTE-M: the copy the server holds once `next` is saved over `prev`. A new row goes to the end there, and no other
 * row moves in that save, so the place the coach gave it is still to be sent.
 */
export function storedCopy(prev: WorkoutBuilderWorkingCopy, next: WorkoutBuilderWorkingCopy): WorkoutBuilderWorkingCopy {
  const rows = withLiveIds(prev.rows, next.rows);
  if (rows.every((r) => r.rowId)) return { ...next, rows };
  const byId = new Map(rows.map((r) => [r.rowId, r]));
  const known = prev.rows.flatMap((r) => (r.rowId && byId.get(r.rowId)) || []);
  return { ...next, rows: [...known, ...rows.filter((r) => !known.includes(r))] };
}

/** ROW-NOTE-M: one change that waits: the copy the coach started from, and the copy as typed. */
export interface CopyChange {
  base: WorkoutBuilderWorkingCopy;
  mine: WorkoutBuilderWorkingCopy;
  /** Copies that were sent and got no answer: the server may hold them. */
  sent?: WorkoutBuilderWorkingCopy[];
}
/** What the phone kept: a change, or the steps alone that an older version of the app kept. */
export type KeptChange = CopyChange | { steps: AutosaveOp[] };

/** How much of the server's plan a copy is: the rows that are the same, less those that are not; in the same place is more. */
function fitOf(theirs: AutosaveDraftRow[], ours: AutosaveDraftRow[]): number {
  const left = ours.slice();
  const same = theirs.filter((their) => {
    const at = left.findIndex((r) => !rowFieldsDiffer(their, r));
    return at >= 0 && left.splice(at, 1).length > 0;
  }).length;
  const inPlace = theirs.filter((their, i) => ours[i] && !rowFieldsDiffer(their, ours[i])).length;
  return same - left.length + inPlace / (theirs.length + 1);
}

/** Pair each of the server's rows with the row of this phone it is: the server's key, and the phone's. */
function namesOf({ rows: theirs, removed }: WorkoutBuilderWorkingCopy, { base, sent = [] }: CopyChange): Map<string, string> {
  const names = new Map<string, string>();
  // A row that an earlier change took out is none of these: the same exercise added since is another row.
  const used = new Set(removed);
  const pair = (rows: AutosaveDraftRow[], same: (their: AutosaveDraftRow, ours: AutosaveDraftRow) => boolean) => {
    for (const their of theirs) {
      if (!their.key || names.has(their.key)) continue;
      const ours = rows.find((r) => r.key && !used.has(r.key) && r.exerciseExternalId === their.exerciseExternalId && same(their, r));
      if (!ours?.key) continue;
      names.set(their.key, ours.key);
      used.add(ours.key);
    }
  };
  // Nobody has saved since: the very row. Then the row as it was sent or as it was before: the copy that is most like the
  // server's plan first, as that is the one the server holds; the last one sent when two are alike.
  pair(base.rows, (their, r) => r.key === their.key || (!!r.rowId && r.rowId === their.rowId));
  const copies = [...[...sent].reverse(), base].map((copy) => ({ rows: copy.rows, fit: fitOf(theirs, copy.rows) })).sort((a, b) => b.fit - a.fit);
  for (const { rows } of copies) pair(rows, (their, r) => !rowFieldsDiffer(their, r));
  // Changed there: the same exercise, the one with most in common first.
  for (let least = ROW_FIELDS.length; least >= 0; least -= 1) {
    pair(base.rows, (their, r) => ROW_FIELDS.filter((f) => fieldOf(their, f) === fieldOf(r, f)).length >= least);
  }
  return names;
}

const ROW_FIELDS = ['sets', 'repsOrDurationSeconds', 'unit', 'restSeconds', 'weightLbs', 'supersetGroupId', 'notes'] as const;
const fieldOf = (row: AutosaveDraftRow, field: (typeof ROW_FIELDS)[number]) => (field === 'unit' ? unitOf(row) : row[field]);

/** `extra` put into `list`, each before the row it stood before in `order`; last when nothing stood after it. */
function weave(list: string[], extra: string[], order: string[]): string[] {
  const out = list.slice();
  for (const key of extra.slice().reverse()) {
    const next = order.slice(order.indexOf(key) + 1).find((k) => out.includes(k));
    out.splice(next === undefined ? out.length : out.indexOf(next), 0, key);
  }
  return out;
}

/** An older version's steps as a change of the plan they are laid on. Its removals and its order are left out. */
function changeOfSteps(theirs: WorkoutBuilderWorkingCopy, steps: AutosaveOp[]): CopyChange {
  const meta = { ...theirs.meta };
  const rows = theirs.rows.slice();
  steps.forEach((op, i) => {
    if (op.op === 'plan_meta') Object.assign(meta, op.meta);
    if (op.op !== 'upsert_exercise') return;
    const { payload: p } = op;
    const at = op.row_id ? rows.findIndex((r) => r.rowId === op.row_id) : rows.length;
    const row: AutosaveDraftRow = {
      key: rows[at]?.key ?? `kept-${i}`, rowId: op.row_id, exerciseExternalId: p.exercise_external_id, sets: Math.max(1, p.sets),
      repsOrDurationSeconds: Math.max(1, p.reps_or_duration_seconds), ...unitField(p.unit), restSeconds: p.rest_seconds ?? null,
      weightLbs: p.weight_lbs ?? null, supersetGroupId: p.superset_group_id ?? null, notes: p.notes ?? null,
    };
    // A row with an id that is gone is left out, and so is a new row the server has already.
    if (at < 0 || (!op.row_id && theirs.rows.some((r) => !rowFieldsDiffer(r, row)))) return;
    rows[at] = row;
  });
  return { base: theirs, mine: { meta, rows } };
}

/**
 * ROW-NOTE-M: the three-way comparison. `theirs` is the server's newest plan; each change is what the coach started from
 * and typed. The answer is what the page shows and what the next save is compared with, both under this phone's row keys:
 *   - a field, the name or the type the coach changed has the coach's value; every other has the server's;
 *   - a row the coach added is there, a row the coach took out is not, a row that is gone on the server stays gone;
 *   - the order is the server's, unless the coach moved something.
 * A copy that was sent and got no answer may be on the server: its values there are the coach's own earlier ones.
 */
export function layChanges(
  theirs: WorkoutBuilderWorkingCopy,
  changes: KeptChange[],
): Required<CopyChange> {
  return changes.reduce<Required<CopyChange>>((below, kept) => {
    const change = 'steps' in kept ? changeOfSteps(below.mine, kept.steps) : kept;
    const { base, mine, sent = [] } = change;
    const names = namesOf(below.mine, change);
    const named = (copy: WorkoutBuilderWorkingCopy): WorkoutBuilderWorkingCopy => ({
      ...copy,
      rows: copy.rows.map((r) => ({ ...r, key: names.get(r.key ?? '') ?? r.key })),
      ...(copy.removed ? { removed: copy.removed.map((k) => names.get(k) ?? k) } : {}),
    });
    const server = named(below.mine);
    const rowsOf = (copy: WorkoutBuilderWorkingCopy) => new Map(copy.rows.map((r) => [r.key ?? '', r]));
    const [there, was, now, ...tried] = [server, base, mine, ...sent].map(rowsOf) as Map<string, AutosaveDraftRow>[];
    /** The coach changed it, or the server has it from the coach already. */
    const isOurs = <T>(before: T, typed: T, onServer: T, triedValues: T[]) =>
      typed !== before || triedValues.some((v) => v !== before && v === onServer);
    const removed = [...new Set([...(server.removed ?? []), ...(mine.removed ?? [])])];

    // The rows: those of both, each with its own fields; the server's others; and the coach's new ones.
    const rows = new Map<string, AutosaveDraftRow>();
    for (const [key, their] of there) {
      if (removed.includes(key)) continue;
      const typed = now.get(key);
      const before = was.get(key) ?? their;
      const row: AutosaveDraftRow = { ...their };
      for (const field of typed ? ROW_FIELDS : []) {
        const copies = tried.flatMap((copy) => copy.get(key) ?? []).map((r) => fieldOf(r, field));
        if (typed && isOurs(fieldOf(before, field), fieldOf(typed, field), fieldOf(their, field), copies)) Object.assign(row, { [field]: typed[field] });
      }
      // A row the server names no unit for keeps the one the page has.
      rows.set(key, { ...row, ...unitField(row.unit ?? typed?.unit) });
    }
    const added = [...now.keys()].filter((key) => !there.has(key) && !was.has(key));
    for (const key of added) rows.set(key, { ...(now.get(key) as AutosaveDraftRow), rowId: undefined });

    // The order: the coach's when the coach moved something, else the server's, with the others woven in.
    const [theirOrder, ourOrder] = [[...there.keys()], [...now.keys()]].map((keys) => keys.filter((k) => rows.has(k)));
    const both = (keys: Iterable<string>) => [...keys].filter((k) => there.has(k) && was.has(k) && now.has(k)).join();
    const moved = isOurs(both(was.keys()), both(now.keys()), both(there.keys()), tried.map((copy) => both(copy.keys())));
    const isNewHere = (k: string) => now.has(k) && !was.has(k);
    const order = moved
      ? weave(ourOrder, theirOrder.filter((k) => !now.has(k)), theirOrder)
      : weave(theirOrder.filter((k) => !isNewHere(k)), ourOrder.filter(isNewHere), ourOrder);

    const name = isOurs(base.meta.name.trim(), mine.meta.name.trim(), server.meta.name.trim(), sent.map((c) => c.meta.name.trim()));
    const type = isOurs(base.meta.type, mine.meta.type, server.meta.type, sent.map((c) => c.meta.type));
    return {
      base: named(below.base),
      mine: {
        meta: { name: (name ? mine : server).meta.name, type: (type ? mine : server).meta.type },
        rows: order.map((key) => rows.get(key) as AutosaveDraftRow),
        removed,
      },
      sent: [...below.sent.map(named), ...sent],
    };
  }, { base: theirs, mine: theirs, sent: [] });
}

/**
 * The ordered diff from `prev` (last saved) to `next` (current working copy).
 * Returns [] when nothing the backend cares about changed (the hook no-ops).
 */
export function diffWorkingCopy(
  prev: WorkoutBuilderWorkingCopy,
  current: WorkoutBuilderWorkingCopy,
): AutosaveOp[] {
  const next = { ...current, rows: withLiveIds(prev.rows, current.rows) };
  const ops: AutosaveOp[] = [];

  // ── plan_meta ──────────────────────────────────────────────────────────────
  const metaPatch: { name?: string; type?: WorkoutType } = {};
  const trimmedNext = next.meta.name.trim();
  const trimmedPrev = prev.meta.name.trim();
  if (trimmedNext.length > 0 && trimmedNext !== trimmedPrev) {
    metaPatch.name = trimmedNext;
  }
  if (next.meta.type !== prev.meta.type) {
    metaPatch.type = next.meta.type;
  }
  if (metaPatch.name !== undefined || metaPatch.type !== undefined) {
    ops.push({ op: 'plan_meta', meta: metaPatch });
  }

  // Index the previous rows by server id for an O(1) "did this row change".
  const prevById = new Map<string, AutosaveDraftRow>();
  for (const r of prev.rows) {
    if (r.rowId) prevById.set(r.rowId, r);
  }
  const nextSavedIds = new Set<string>();
  for (const r of next.rows) {
    if (r.rowId) nextSavedIds.add(r.rowId);
  }

  // ── upsert_exercise ─────────────────────────────────────────────────────────
  // 1-indexed order is the row's position in the NEXT array.
  next.rows.forEach((row, idx) => {
    const order = idx + 1;
    if (!row.rowId) {
      // Brand-new on-device row — insert (no row_id; server assigns one).
      ops.push({ op: 'upsert_exercise', payload: toRowPayload(row, order) });
      return;
    }
    const before = prevById.get(row.rowId);
    if (!before) {
      // Had an id we did not know before (e.g. a rebase brought it in) — upsert
      // it WITH the id so the server replaces rather than duplicates.
      ops.push({
        op: 'upsert_exercise',
        row_id: row.rowId,
        payload: toRowPayload(row, order),
      });
      return;
    }
    // Known row: emit an upsert only if a persisted field OR its order changed.
    const prevOrder = prev.rows.findIndex((p) => p.rowId === row.rowId) + 1;
    if (rowFieldsDiffer(before, row) || prevOrder !== order) {
      ops.push({
        op: 'upsert_exercise',
        row_id: row.rowId,
        payload: toRowPayload(row, order),
      });
    }
  });

  // ── remove_exercise ─────────────────────────────────────────────────────────
  // A previously-saved row the coach took out. (An unsaved row that was added
  // then removed never had an id, so it correctly produces no op.) A row that is
  // merely missing here was never loaded, and is left alone.
  for (const r of prev.rows) {
    if (r.rowId && !nextSavedIds.has(r.rowId) && (!r.key || next.removed?.includes(r.key))) {
      ops.push({ op: 'remove_exercise', row_id: r.rowId });
    }
  }

  // ── reorder ──────────────────────────────────────────────────────────────────
  // Only when the order of the SURVIVING server rows actually changed. A reorder
  // must name every live row, and a new row has no id yet: while there is one,
  // the order waits for the save that follows the read-back (storedCopy).
  // We compare the surviving-id sequences prev→next.
  const prevSurvivingIds = prev.rows
    .filter((r) => r.rowId && nextSavedIds.has(r.rowId))
    .map((r) => r.rowId as string);
  const nextSavedIdSeq = next.rows
    .filter((r) => r.rowId)
    .map((r) => r.rowId as string);
  const orderChanged =
    nextSavedIdSeq.length > 1 &&
    nextSavedIdSeq.length === next.rows.length &&
    (prevSurvivingIds.length !== nextSavedIdSeq.length ||
      prevSurvivingIds.some((id, i) => id !== nextSavedIdSeq[i]));
  if (orderChanged) {
    ops.push({ op: 'reorder', row_ids: nextSavedIdSeq });
  }

  return ops;
}
