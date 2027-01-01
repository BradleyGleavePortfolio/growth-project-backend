// PR-9 fire_at computation, extracted so PR-17 ("push to existing") can
// reuse the EXACT same per-cadence math without duplicating it. The
// original lived as a private method on PurchaseFanoutService; the body
// is byte-identical to PR-9's documented rule set (see
// purchase-fanout.service.ts header for the canonical contract).
//
// Anchor semantics (LAW):
//   - `relative_to_purchase` is anchored to the BUYER'S OWN purchase time
//     (or completion/milestone time, when PR-11 expands to those kinds).
//     Callers MUST NOT pass the coach's "now" as the anchor — that would
//     make a relative push collapse every buyer onto the same shifted
//     fire_at, which is precisely the bug decision #2 is designed to
//     avoid.
//     PACKAGE-DAYS-BE: at a purchase it counts the CLIENT'S OWN days (planPiece below), Day 1 being the day
//     of the purchase where the client is. computeFireAt itself knows no zone and counts 24 hours a day; it
//     is left for the pieces that are not texts in push-to-existing.
//     MSG-TIME-BE: a text with `after_minutes` has no day: it goes out that many minutes after the anchor, whatever
//     the zone, known or not.
//   - `fixed_calendar` ignores the anchor and uses payload.release_at.
//   - `immediate` and a past `fixed_calendar` both return `now` so a
//     downstream materialiser/dispatcher picks them up at the next tick.

import {
  civilDayNumber,
  civilFromDayNumber,
  zonedParts,
  zonedWallTimeToUtc,
} from '../broadcasts/tz';
import {
  resolveRecipientTimeZone,
  resolveRecipientTimeZoneWithSource,
} from '../notifications/recipient-timezone';
import { CHECK_IN } from './asset-resolvers/assignable-asset-resolver.interface';

export type CadenceKind =
  | 'immediate'
  | 'relative_to_purchase'
  | 'fixed_calendar'
  | 'on_completion'
  | 'on_milestone';

export function computeFireAt(
  kind: CadenceKind | string,
  payload: unknown,
  anchor: Date,
  now: Date,
): Date | null {
  switch (kind) {
    case 'immediate':
      return now;
    case 'relative_to_purchase': {
      const minutes = minutesAfter(payload);
      if (minutes !== null) return new Date(anchor.getTime() + minutes * 60_000);
      const offset = readOffsetDays(payload);
      return offset === null ? null : new Date(anchor.getTime() + offset * 24 * 3600 * 1000);
    }
    case 'fixed_calendar': {
      const releaseAt = readReleaseAt(payload);
      if (!releaseAt) return now;
      if (releaseAt.getTime() <= now.getTime()) return now;
      return releaseAt;
    }
    case 'on_completion':
    case 'on_milestone':
      return null;
    default:
      return null;
  }
}

/**
 * What a CLIENT'S row waits for (its cadence_payload). An On completion piece whose coach named none gets
 * the nearest piece before it in `pieces`, the package as it is now without pieces taken out, when that is a
 * workout: nothing else can be finished. Named by id, it no longer matters where the pieces stand when the coach changes the package later. The first piece
 * has none before it and stays {}; every other kind keeps its payload.
 * `row` is the client's row as it is, for push-to-existing: one that waits already keeps what it waits for.
 */
export function clientCadencePayload(
  piece: { cadence_kind: string; cadence_payload: unknown; display_order: number },
  pieces: ReadonlyArray<{ id: string; display_order: number; asset_type: string }>,
  row?: { cadence_kind: string; cadence_payload: unknown },
): unknown {
  const own = piece.cadence_payload as { depends_on_content_id?: unknown } | null;
  if (piece.cadence_kind !== 'on_completion' || own?.depends_on_content_id) return own;
  if (row?.cadence_kind === 'on_completion') return row.cadence_payload;
  let before: { id: string; display_order: number; asset_type: string } | undefined;
  for (const p of pieces) {
    if (p.display_order >= piece.display_order) continue;
    if (!before || p.display_order > before.display_order) before = p;
  }
  // Only a workout can be finished. Behind anything else the trigger's own rule decides, by today's places.
  return before?.asset_type === 'workout_plan' ? { depends_on_content_id: before.id } : own;
}

/** MSG-TIME-BE: how many minutes after the purchase a text goes out; null for a piece that has a day, or none. */
export function minutesAfter(payload: unknown): number | null {
  const minutes = (payload as { after_minutes?: unknown } | null | undefined)?.after_minutes;
  return typeof minutes === 'number' ? minutes : null;
}

/** Null when the piece names no day: that is never Day 1. */
function readOffsetDays(payload: unknown): number | null {
  if (
    payload &&
    typeof payload === 'object' &&
    typeof (payload as { offset_days?: unknown }).offset_days === 'number'
  ) {
    const v = (payload as { offset_days: number }).offset_days;
    return Number.isFinite(v) && v >= 0 ? v : 0;
  }
  return null;
}

function readReleaseAt(payload: unknown): Date | null {
  if (
    payload &&
    typeof payload === 'object' &&
    typeof (payload as { release_at?: unknown }).release_at === 'string'
  ) {
    const raw = (payload as { release_at: string }).release_at;
    const ms = Date.parse(raw);
    if (!Number.isNaN(ms)) return new Date(ms);
  }
  return null;
}

// ── PACKAGE-DAYS-BE: the day and the hour of a client ────────────────────

/** A message or a check-in of a package: it is sent into the chat. */
export const isText = (piece: { asset_type: string }) => piece.asset_type === 'auto_message';
export const isCheckIn = (piece: { asset_type: string; asset_id: string }) =>
  isText(piece) && piece.asset_id === CHECK_IN;
/** The two kinds that have a day, and for a text an hour. */
export const hasDay = (cadence_kind: string) =>
  cadence_kind === 'relative_to_purchase' || cadence_kind === 'fixed_calendar';

/** In the client's row only, never in the coach's piece: the client's Day 1 and the date this one is planned for. */
export interface DayPlan {
  day1: string;
  on: string;
  /** A person picked this day (the push to those who bought). */
  hand?: true;
  /** The client's own zone was not known: planned early, and the gate holds it until the hour where they are. */
  early?: true;
}

interface Timed {
  asset_type: string;
  cadence_kind: string;
  cadence_payload: unknown;
}

/** The hour of a text whose coach picked none. */
const FIRST_HOUR = '09:00';
const fields = (payload: unknown) => (payload ?? {}) as { at?: string; plan?: DayPlan };
export const planOf = (payload: unknown): DayPlan | undefined => fields(payload).plan;

type Zones = Parameters<typeof resolveRecipientTimeZone>[0];
/** The clock a client is read on; `own` when the client gave it, else it is only the best guess. */
export interface Clock {
  zone: string;
  own: boolean;
}

/** The zone a coach's own phone gave, then the coach's profile. */
export const coachZone = (db: Zones, coachId: string) => resolveRecipientTimeZone(db, coachId);

/**
 * The client's own zone, then the coach's profile, then the coach's phone, then Los Angeles. A client who joins with
 * a code or buys on the web has none yet at the purchase. A false one never stops a purchase.
 */
export async function clientClock(
  db: Zones,
  clientId: string,
  coach: string | (() => Promise<string | null>),
): Promise<Clock> {
  const found = await resolveRecipientTimeZoneWithSource(db, clientId);
  if (found) return { zone: found.timeZone, own: found.source !== 'assigned_coach' };
  const guess = typeof coach === 'string' ? await coachZone(db, coach) : await coach();
  return { zone: guess ?? 'America/Los_Angeles', own: false };
}

/** The clocks of many clients of one coach, ten at a time: read before a transaction, never one by one inside it. */
export async function clientClocks(
  db: Zones,
  clientIds: string[],
  coachId: string,
): Promise<Map<string, Clock>> {
  const ids = [...new Set(clientIds)];
  const clocks = new Map<string, Clock>();
  let coach: Promise<string | null> | undefined;
  const once = () => (coach ??= coachZone(db, coachId));
  for (let i = 0; i < ids.length; i += 10) {
    const ten = ids.slice(i, i + 10);
    const read = await Promise.all(ten.map((id) => clientClock(db, id, once)));
    ten.forEach((id, n) => clocks.set(id, read[n]));
  }
  return clocks;
}

const pad = (n: number) => String(n).padStart(2, '0');
const written = (d: { year: number; month: number; day: number }) =>
  `${d.year}-${pad(d.month)}-${pad(d.day)}`;

/** The calendar date in `zone`, 'YYYY-MM-DD'. */
export const localDate = (at: Date, zone: string) => written(zonedParts(at, zone));

function daysAfter(date: string, days: number): string {
  const [year, month, day] = date.split('-').map(Number);
  return written(civilFromDayNumber(civilDayNumber(year, month, day) + days));
}

/** When the clock in `zone` reads `at` on `date`. An hour the clocks skip that night is the first one after it. */
function moment(date: string, at: string, zone: string): Date {
  const [year, month, day] = date.split('-').map(Number);
  const [hour, minute] = at.split(':').map(Number);
  const found = zonedWallTimeToUtc(year, month, day, hour, minute, zone);
  // East of Greenwich the search ends just before a skipped hour, so the missing part is added.
  const p = zonedParts(found, zone);
  const short =
    Date.UTC(year, month - 1, day, hour, minute) -
    Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute);
  return short > 0 ? new Date(found.getTime() + short) : found;
}

/** The hour of a planned row on its date where the client is now, or null for a row without a plan. */
export function plannedMoment(payload: unknown, zone: string): Date | null {
  const { at, plan } = fields(payload);
  return plan ? moment(plan.on, at ?? FIRST_HOUR, zone) : null;
}

const later = (a: Date, b: Date) => (a > b ? a : b);

/** When a text is first looked at: its hour, or for a client whose own zone is not known that hour in New York too. */
function firstLook(date: string, at: string, { zone, own }: Clock): Date {
  const hour = moment(date, at, zone);
  const east = moment(date, at, 'America/New_York');
  return own || hour < east ? hour : east;
}

/**
 * When a piece goes out to a client who bought at `purchase`, and for a text on a day or a date its plan. Null: a
 * text whose date was over before the purchase, which is not planned at all. Nothing is earlier than the purchase.
 * `now` counts only for the kinds without a day and for a date of a piece that is not a text, as before. A text that
 * waits some minutes has no day and no plan, so no zone moves it.
 */
export function planPiece(
  piece: Timed,
  purchase: Date,
  now: Date,
  clock: Clock,
  day1 = localDate(purchase, clock.zone),
): { fire_at: Date | null; plan?: DayPlan } | null {
  const { cadence_kind: kind, cadence_payload: payload } = piece;
  const { zone, own } = clock;
  const text = isText(piece);
  const days = kind === 'relative_to_purchase' ? readOffsetDays(payload) : null;
  if (days === null && !(text && kind === 'fixed_calendar'))
    return { fire_at: computeFireAt(kind, payload, purchase, now) };
  const on =
    days !== null ? daysAfter(day1, days) : localDate(readReleaseAt(payload) ?? purchase, zone);
  if (!text) return { fire_at: later(moment(on, '00:00', zone), purchase) };
  if (on < day1) return null;
  const at = fields(payload).at ?? FIRST_HOUR;
  const plan: DayPlan = { day1, on, ...(!own && { early: true as const }) };
  return { fire_at: later(firstLook(on, at, clock), purchase), plan };
}

/**
 * The same for a text whose day a person picked: that calendar day where the client is, at the piece's hour. The day is
 * read on the clock of the coach who picked it (the phone names a day by its midnight there), or on the client's when
 * the coach has none. "Right away" picked for today goes out now, and the row carries the date and the hour it is where
 * the client is, so that no gate holds it back. So many minutes after the purchase, picked for today, goes out now too,
 * or when the minutes of a client who has just bought are over; for a later day it has no hour, so it comes at 9:00.
 */
export function planByHand(
  piece: Timed,
  picked: Date,
  purchase: Date,
  now: Date,
  clock: Clock,
  pressed: string | null,
): { fire_at: Date; cadence_payload: object } {
  const { zone } = clock;
  const day = localDate(picked, pressed ?? zone);
  const own = fields(piece.cadence_payload);
  const plan = (on: string): DayPlan => ({
    ...{ day1: localDate(purchase, zone), on, hand: true },
    ...(!clock.own && { early: true }),
  });
  const today = day <= localDate(now, pressed ?? zone);
  if (today && minutesAfter(own) !== null) {
    const due = computeFireAt(piece.cadence_kind, own, purchase, now);
    return { fire_at: due ? later(due, now) : now, cadence_payload: own };
  }
  if (today && piece.cadence_kind === 'immediate') {
    const { hour, minute } = zonedParts(now, zone);
    const at = `${pad(hour)}:${pad(minute)}`;
    return { fire_at: now, cadence_payload: { ...own, at, plan: plan(localDate(now, zone)) } };
  }
  const fire_at = later(firstLook(day, own.at ?? FIRST_HOUR, clock), now);
  return { fire_at, cadence_payload: { ...own, plan: plan(day) } };
}
