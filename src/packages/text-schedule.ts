// PACKAGE-REPEATS-BE: how often a message or a check-in of a package goes out and until when. Pure rules on calendar
// dates ('YYYY-MM-DD') without a zone or a database, so a change of the clocks never moves a day; the hour is added in
// drip-fire-at.ts. The dates of a repeat are counted from its first day, never from a Monday or from today.
import { civilDayNumber, civilFromDayNumber } from '../broadcasts/tz';

/** The hour of a text whose coach picked none. */
export const FIRST_HOUR = '09:00';

type Repeat = { every_days: number } | { weekdays: number[]; every_weeks: number };
type Ends = { times?: number; offset_days?: number; date?: string };
interface Settings {
  offset_days?: number;
  release_at?: string;
  at?: string;
  repeat?: Repeat;
  ends?: Ends;
  paused?: true;
}
/** One of the dates of a repeat, and which one this is for the client, from 1. */
export interface Turn {
  on: string;
  n: number;
}
/** The date where the client is, and whether the hour of the text has gone by there today. */
export interface Today {
  date: string;
  hourGone: boolean;
}

const settings = (payload: unknown) => (payload ?? {}) as Settings;
export const repeats = (payload: unknown) => settings(payload).repeat !== undefined;
export const isPaused = (payload: unknown) => settings(payload).paused === true;

const pad = (n: number) => String(n).padStart(2, '0');
export const written = (d: { year: number; month: number; day: number }) =>
  `${d.year}-${pad(d.month)}-${pad(d.day)}`;
const dayNumber = (date: string) => {
  const [year, month, day] = date.split('-').map(Number);
  return civilDayNumber(year, month, day);
};
export const daysAfter = (date: string, days: number) =>
  written(civilFromDayNumber(dayNumber(date) + days));

/**
 * A repeat as a round of `length` days that begins on its first day again and again, and the days in it that count.
 * Weekdays: blocks of 7 days from the first day on, and every_weeks of them make one round.
 */
function round(repeat: Repeat, first: number): { length: number; days: number[] } {
  if ('every_days' in repeat) return { length: repeat.every_days, days: [0] };
  const weekday = civilFromDayNumber(first).weekday;
  const days = repeat.weekdays.map((wanted) => (wanted - weekday + 7) % 7).sort((a, b) => a - b);
  return { length: repeat.every_weeks * 7, days };
}

/** How many dates of the repeat lie before `day`. */
function datesBefore({ length, days }: ReturnType<typeof round>, first: number, day: number) {
  if (day <= first) return 0;
  const rounds = Math.floor((day - first) / length);
  const rest = day - first - rounds * length;
  return rounds * days.length + days.filter((d) => d < rest).length;
}

/** The turn at place `index` of the repeat, or null when that one lies behind its end. */
function turn(payload: unknown, first: number, day1: string, index: number, n: number) {
  const { repeat, ends } = settings(payload);
  const { length, days } = round(repeat!, first);
  const at = first + Math.floor(index / days.length) * length + days[index % days.length];
  const on = written(civilFromDayNumber(at));
  const over =
    (ends?.times !== undefined && n > ends.times) ||
    (ends?.offset_days !== undefined && on > daysAfter(day1, ends.offset_days)) ||
    (ends?.date !== undefined && on > ends.date);
  return over ? null : { on, n };
}

/** The first day whose hour is still ahead. */
const ahead = ({ date, hourGone }: Today) => dayNumber(date) + (hourGone ? 1 : 0);

/**
 * The first date of a repeat whose hour is still ahead, later than `after`, the last one the client was given. The
 * number stays the one it has. Null: it is over.
 */
export function firstAhead(
  payload: unknown,
  first: string,
  plan: { day1: string; n?: number; after?: string },
  today: Today,
): Turn | null {
  const start = dayNumber(first);
  const from = Math.max(ahead(today), plan.after ? dayNumber(plan.after) + 1 : start);
  const index = datesBefore(round(settings(payload).repeat!, start), start, from);
  return turn(payload, start, plan.day1, index, plan.n ?? 1);
}

/**
 * The next one after `taken`: the next date whose hour is still ahead. Its number counts every date that went by,
 * whether it was sent or not. Null: the text goes once, or it is over.
 */
export function oneAfter(
  payload: unknown,
  first: string,
  taken: { day1: string; on: string; n?: number },
  today: Today,
): Turn | null {
  const { repeat } = settings(payload);
  if (!repeat) return null;
  const start = dayNumber(first);
  const rhythm = round(repeat, start);
  const next = datesBefore(rhythm, start, dayNumber(taken.on) + 1);
  const index = Math.max(next, datesBefore(rhythm, start, ahead(today)));
  return turn(payload, start, taken.day1, index, (taken.n ?? 1) + 1 + index - next);
}

/**
 * One fixed form of a schedule, to see whether two are the same: the kind, the day or the moment, the hour, how often
 * and until when. The plan of a client's row, a pause and the questions of a check-in are not part of it.
 */
export function scheduleForm(cadence_kind: string, payload: unknown): string {
  const { offset_days, release_at, at, repeat, ends } = settings(payload);
  const often =
    repeat &&
    ('every_days' in repeat ? [repeat.every_days] : [repeat.weekdays, repeat.every_weeks]);
  const until = ends && [ends.times, ends.offset_days, ends.date];
  const day = release_at === undefined ? offset_days : Date.parse(release_at);
  return JSON.stringify([cadence_kind, day, at ?? FIRST_HOUR, often, until]);
}
