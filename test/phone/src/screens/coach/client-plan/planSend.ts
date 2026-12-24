// @ts-nocheck
/**
 * PLAN-DAY-SEND-M: sending one changed day of one client, as plain functions: which key goes with which request, and what
 * a refusal means for the page. Nothing is kept for later and nothing is sent by itself.
 */
import { asRecord, errorStatus, type ApiErrorLike } from '../../../types/common';
import { generateIdempotencyKey } from '../../../utils/idempotency';
import type { PlanDay, PlanWeek, SaveBody } from './planTypes';
import { mondayOf } from './planWeek';

export const DID_NOT_SAVE = 'That did not save. Check your connection, then try again.';

/** What the page says after a change reached the client: its large line and the sentence under it. */
export const sentWords = (first: string | null): [string, string] => [
  `Changed for ${first ?? 'your client'}`,
  `${first ?? 'Your client'} sees the change the next time this workout opens. Done days and a workout in progress stay as they were.`,
];

/** The keys of requests that have no answer yet, each by its request. */
export type OpenKeys = Record<string, string>;
/**
 * One key for one request: sent again after a lost answer, the server knows it and changes the day once. With an answer the
 * page forgets them all: a day set back by hand has the text of an older version again, and must not get its old answer.
 */
export function keyFor(open: OpenKeys, dayId: string, body: SaveBody): string {
  const request = JSON.stringify([dayId, body]);
  return (open[request] ??= generateIdempotencyKey());
}

/**
 * The line of a refusal that ends the change: the week is read again and shows the day as it is. Null for everything else,
 * a code nobody knows too: then the change stays and can be sent again.
 */
export function refusalLine(error: unknown, first: string | null): string | null {
  const status = errorStatus(error);
  if (status === 404) return `This workout is no longer on ${first ? `${first}'s` : "your client's"} plan.`;
  switch (status === 409 ? asRecord((error as ApiErrorLike).response?.data)?.code : null) {
    case 'day_changed': return 'This day was changed somewhere else a moment ago. Here it is now. Make your change again.';
    case 'day_done': return `${first ?? 'Your client'} has finished this workout, so it stays as it was.`;
    case 'day_left_out': return `${first ?? 'Your client'} left this day out.`;
    default: return null;
  }
}

/** The kept week with the day as the server gave it back; without it when the client has moved it to another week since. */
export const withDay = (w: PlanWeek, day: PlanDay): PlanWeek => ({
  ...w,
  days: w.days.map((d) => (d.id === day.id ? day : d))
    .filter((d) => d.id !== day.id || mondayOf(d.day) === w.week_start)
    .sort((a, b) => a.day.localeCompare(b.day)),
});
