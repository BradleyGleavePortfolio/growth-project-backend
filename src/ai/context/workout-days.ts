import type { ClientContext, ClientContextWorkoutAssignment } from './client-context.types';

/**
 * Planned days read for a text: the newest up to and including today (for a look at more than a week, two for each of
 * its days), and the next ones ahead.
 */
export const daysRead = (windowDays = 7) => ({
  behind: windowDays > 7 ? 2 * windowDays : 10,
  ahead: 10,
});
const DAY_MS = 86_400_000;
const PROGRAM_AHEAD = 4;

type Days = ClientContextWorkoutAssignment[];

/** The days up to the client's own today, newest first, and those after it, nearest first. */
function parts({ recent_workout_assignments: days, workouts_today: today }: ClientContext) {
  const ahead = days.filter((d) => d.date > today);
  const behind = days.filter((d) => !(d.date > today));
  return {
    behind: behind.sort((a, b) => b.date.localeCompare(a.date)),
    ahead: ahead.sort((a, b) => a.date.localeCompare(b.date)),
  };
}

/** The client's own day, said above the facts of a text: without it an open workout of today reads as a missed one. */
export const todayLine = (ctx: ClientContext): string =>
  `Today is ${ctx.workouts_today} for this client: a workout of that day may still be done, a later one is ahead, not missed.`;

/**
 * The look at a client: the last seven days with today, at most seven workouts, the nearest ahead, then older ones, ten
 * in all. A look at more days holds every workout of them that was read, and three ahead (more, and older ones, only up
 * to ten).
 */
export function daysForLook(ctx: ClientContext, windowDays = 7): Days {
  const { behind, ahead } = parts(ctx);
  const back = (Math.max(7, windowDays) - 1) * DAY_MS;
  const first = new Date(Date.parse(ctx.workouts_today) - back).toISOString().slice(0, 10);
  const inTime = behind.filter((d) => d.date >= first).length;
  const count = windowDays > 7 ? inTime : Math.min(7, inTime);
  const next = ahead.slice(0, Math.max(3, 10 - count));
  return [...behind.slice(0, count), ...next, ...behind.slice(count, 10 - next.length)];
}

/** The draft of a program: eight, half of them behind and half ahead; where one side is short the other fills up. */
export function daysForProgram(ctx: ClientContext): Days {
  const { behind, ahead } = parts(ctx);
  const next = ahead.slice(0, Math.max(PROGRAM_AHEAD, 8 - behind.length));
  return [...behind.slice(0, 8 - next.length), ...next];
}
