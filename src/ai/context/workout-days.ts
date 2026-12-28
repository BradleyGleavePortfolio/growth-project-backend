import type { ClientContext, ClientContextWorkoutAssignment } from './client-context.types';

/** Planned days read for a text: the newest up to and including today, and the next ones ahead. */
export const DAYS_READ = { behind: 10, ahead: 10 };
const SIX_DAYS_MS = 6 * 86_400_000;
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

/** The weekly look: the last seven days with today, at most seven workouts, the nearest ahead, then older ones. */
export function daysForWeek(ctx: ClientContext): Days {
  const { behind, ahead } = parts(ctx);
  const first = new Date(Date.parse(ctx.workouts_today) - SIX_DAYS_MS).toISOString().slice(0, 10);
  const count = Math.min(7, behind.filter((d) => d.date >= first).length);
  return [...behind.slice(0, count), ...ahead, ...behind.slice(count)].slice(0, 10);
}

/** The draft of a program: eight, half of them behind and half ahead; where one side is short the other fills up. */
export function daysForProgram(ctx: ClientContext): Days {
  const { behind, ahead } = parts(ctx);
  const next = ahead.slice(0, Math.max(PROGRAM_AHEAD, 8 - behind.length));
  return [...behind.slice(0, 8 - next.length), ...next];
}
