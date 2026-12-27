import { COACH_TEXT_MAX } from '../../workout-builder/workout-builder.dto';

type Raw = Record<string, unknown>;
const asRaw = (v: unknown): Raw =>
  v && typeof v === 'object' && !Array.isArray(v) ? (v as Raw) : {};

/**
 * AI-WEEK-NOTE-BE (owner list item 29, ALM-D124 Option 1): the coach's week
 * notes on an AI workout draft, by week number, as the coach day-note route
 * stores a note (PATCH /assignments/:id, UpdateAssignmentDto.client_note): at
 * most COACH_TEXT_MAX characters as sent, trimmed, blank is none. A note that
 * route would refuse is left out, so approve never fails over a note.
 *
 * Two saved shapes. Today's app saves its screen view, so `weeks` becomes a
 * list of { week, notes, days }. The phone from m#1086 on saves
 * `week_notes: [{ week, notes }]` and puts the week count back in `weeks`
 * whenever it saves, so a `weeks` list is always the newer save.
 */
export function aiWeekNotes(payload: unknown): Map<number, string> {
  const raw = asRaw(payload);
  const list: unknown[] = Array.isArray(raw.weeks)
    ? raw.weeks
    : Array.isArray(raw.week_notes)
      ? raw.week_notes
      : [];
  const out = new Map<number, string>();
  for (const item of list) {
    const { week, notes } = asRaw(item);
    if (typeof week !== 'number' || typeof notes !== 'string' || notes.length > COACH_TEXT_MAX) {
      continue;
    }
    const note = notes.trim();
    if (note) out.set(week, note);
  }
  return out;
}
