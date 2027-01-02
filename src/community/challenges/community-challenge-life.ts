import { ConflictException } from '@nestjs/common';
import type { CommunityChallenge } from '@prisma/client';

/**
 * CHALLENGE-LIFE-BE: what a challenge takes, and when. It opens at `starts_at` (at once without one) and is over at
 * `ends_at`, when the coach ends it (POST .../end) or when the minute job closes it (community-challenges.scheduler.ts).
 * The clock counts, not only the status, so a challenge is over in the minute before the job comes by too.
 */

/** A session saved on a phone without signal still counts for this long after the end. */
export const LATE_LOG_MS = 24 * 60 * 60 * 1000;

type Life = Pick<CommunityChallenge, 'status' | 'starts_at' | 'ends_at'>;

export const hasStarted = (c: Life, now: Date): boolean => !c.starts_at || c.starts_at <= now;

export const hasEnded = (c: Life, now: Date): boolean =>
  c.status === 'completed' || (c.ends_at !== null && c.ends_at <= now);

/** The 409 a phone tells apart by its code. */
export const refused = (why: 'not_started' | 'ended' | 'unit_fixed'): ConflictException =>
  new ConflictException({ error: 'conflict', code: `community.challenge.${why}` });

/** Joining and changing: until the end. */
export function assertRuns(c: Life, now: Date): void {
  if (hasEnded(c, now)) throw refused('ended');
}

/** LAST-MENDS-8: lowering the own total: while it runs, so a result that is out stays. */
export const takesCorrection = (c: Life, now: Date): boolean =>
  hasStarted(c, now) && !hasEnded(c, now);

/** Logging: from the start until a day after the end. */
export function assertTakesLog(c: Life, now: Date): void {
  if (!hasStarted(c, now)) throw refused('not_started');
  const late = c.ends_at ? now.getTime() - c.ends_at.getTime() >= LATE_LOG_MS : hasEnded(c, now);
  if (late) throw refused('ended');
}
