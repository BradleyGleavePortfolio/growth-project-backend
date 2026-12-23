import { formatTrialDate } from '../packages/trials/trial-copy';
import { SUPPORT_EMAIL } from '../public-pages/trust-pages.html';

/**
 * The coach's alert when a client's bank opens a dispute or inquiry
 * (DISPUTE-WORDS-BE; words approved by the owner, #ALM-E166). Coach payments
 * are charged on TGP's own Stripe account (separate charges and transfers), so
 * TGP answers the bank and the coach has no place in Stripe to answer it.
 *
 * `dueBy` shows as "Jan 4" in `timeZone` (UTC when null); with no due date, or
 * one already past, the deadline sentence is left out. The text runs past the
 * inbox's 160-character cut, so a sender must pass `sender_words: true`.
 */
export function disputeOpenedNotice(
  dueBy: Date | null,
  timeZone: string | null,
  now: Date = new Date(),
): string {
  const body =
    "A client's bank opened a dispute or inquiry about a payment. TGP answers the bank for you. " +
    'Email proof of your coaching, such as the program you built or session dates, to ' +
    `${SUPPORT_EMAIL} as soon as you can.`;
  if (!dueBy || dueBy.getTime() <= now.getTime()) return body;
  return `${body} The bank's deadline is ${formatTrialDate(dueBy, timeZone)}.`;
}
