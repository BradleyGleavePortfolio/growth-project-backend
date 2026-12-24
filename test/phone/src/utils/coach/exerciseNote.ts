// @ts-nocheck
/**
 * ROW-NOTE-M: the coach's note on one exercise of a plan (WorkoutPlanExercise.notes).
 *
 * A row from the consultation programs starts its note with its unit, "REPS." or "SECONDS.". The coach never sees that
 * word. It stays in front of what the coach writes, because a server that is sent no unit still reads the unit from it.
 */
import type { ExerciseUnit } from '../workout/exerciseUnit';

/** The longest note the server takes. */
export const NOTE_MAX = 500;

/** A row's note as the builder holds it: the coach's words as typed, with the marker kept apart from them. */
export interface RowNote {
  notes: string | null;
  note_marker?: string;
}

/** The note of a row the server sent. A marked row that came without its unit gets it here: a cleared note cannot lose it. */
export function readRowNote(row: { notes: string | null; unit?: unknown }): RowNote & { unit?: ExerciseUnit } {
  const [start, marker] = /^(REPS\.|SECONDS\.)\s*/.exec(row.notes ?? '') ?? [];
  if (!row.notes || start === undefined) return { notes: row.notes };
  return {
    notes: row.notes.slice(start.length),
    note_marker: marker,
    ...(row.unit === 'reps' || row.unit === 'seconds' ? {} : { unit: marker === 'SECONDS.' ? 'seconds' : 'reps' }),
  };
}

/** The note as it is sent: no spaces around it, and null when nothing is left, so the client has no blank line. */
export function noteToSave(row: RowNote): string | null {
  const text = row.notes?.trim();
  if (!text) return null;
  return row.note_marker ? `${row.note_marker} ${text}` : text;
}

/** How many letters the coach can type on this row. */
export const noteRoom = (row: RowNote): number => NOTE_MAX - (row.note_marker ? row.note_marker.length + 1 : 0);

/** The note as the client reads it: without the marker, and nothing when no words are left. */
export const noteForClient = (notes: string | null | undefined): string | undefined =>
  readRowNote({ notes: notes ?? null }).notes?.trim() || undefined;
