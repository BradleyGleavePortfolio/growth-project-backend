import { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import type { StripeConnectApiService } from '../connect/stripe-connect-api.service';
import type { PrismaService } from '../prisma.service';

// PAUSE-TRUE: what the server keeps of a paused plan (ClientPurchase.billing_paused_until), so that the client reads the
// pause and not a charge that will not come. Stripe decides what is charged; this file only decides what is said.
//   null         Stripe was not asked yet (every plan from before this column): no next charge is named.
//   NOT_PAUSED   Stripe bills the plan.
//   a later day  Stripe leaves every charge before it out; NO_END when nobody set an end.
const NOT_PAUSED = new Date(0);
const NO_END = new Date('9999-12-31T00:00:00.000Z');

/** Stripe's pause on a subscription, as every read and notice of it carries it (null: none). */
export interface PausableSubscription {
  pause_collection?: { resumes_at?: number | null } | null;
}

type Kept = Date | null | undefined;
const same = (a: Kept, b: Kept) => (a?.getTime() ?? null) === (b?.getTime() ?? null);

/** What this answer of Stripe says; undefined when it does not speak of a pause. */
export function pausedUntil(sub: PausableSubscription): Date | undefined {
  const pause = sub.pause_collection;
  if (pause === undefined) return undefined;
  if (!pause) return NOT_PAUSED;
  return typeof pause.resumes_at === 'number' ? new Date(pause.resumes_at * 1000) : NO_END;
}

/**
 * Is the charge due at `chargeAt` left out? A pause that is over before it changes nothing: that charge comes.
 * null: not known, so nobody may be told of a charge nor of a pause.
 */
export function chargeLeftOut(
  until: Kept,
  chargeAt: Date | null,
  now = new Date(),
): boolean | null {
  if (!until) return null;
  return until > now && (!chargeAt || until > chargeAt);
}

/**
 * What a notice keeps. `seen` is the kept value before the notice's own Stripe read: when it has changed since (the
 * coach's tap, another notice), nobody knows which of the two is newer, so it is "not asked" and the next look asks.
 */
export function pauseFromNotice(
  sub: PausableSubscription,
  kept: Kept,
  seen: Kept,
): Pick<ClientPurchase, 'billing_paused_until'> | undefined {
  const until = pausedUntil(sub);
  if (until === undefined || same(until, kept)) return undefined;
  return { billing_paused_until: same(seen, kept) ? until : null };
}

type PauseRow = Pick<ClientPurchase, 'id' | 'billing_paused_until'>;
const logger = new Logger('BillingPause');

/**
 * Keeps Stripe's own answer on the plan, and on the row in hand. Only over the value that row was read with: a newer
 * one stands. Never throws: the pause is at Stripe whatever is kept here, and its notice follows.
 */
export async function keepPause(
  prisma: Pick<PrismaService, 'clientPurchase'>,
  row: PauseRow,
  sub: PausableSubscription,
): Promise<void> {
  const until = pausedUntil(sub);
  const before = row.billing_paused_until ?? null;
  if (until === undefined || same(until, before)) return;
  row.billing_paused_until = until;
  try {
    await prisma.clientPurchase.updateMany({
      where: { id: row.id, billing_paused_until: before },
      data: { billing_paused_until: until },
    });
  } catch (err) {
    logger.warn(
      `pause not kept purchase=${row.id}: ${err instanceof Error ? err.name : 'unknown'}`,
    );
  }
}

/** A page of the client never waits longer for Stripe; the next look asks again. */
const ASK_MS = 3_000;
const tooSlow = () =>
  new Promise<never>((_, reject) => setTimeout(() => reject(new Error('slow')), ASK_MS).unref());

type AskedRow = PauseRow &
  Pick<ClientPurchase, 'entitlement_active' | 'cancel_at_period_end' | 'stripe_subscription_id'>;

/** The client's look at plans from before the column: Stripe is asked once for each, and the answer is kept. */
export async function askPause(
  prisma: PrismaService,
  stripe: StripeConnectApiService,
  rows: AskedRow[],
): Promise<void> {
  await Promise.all(
    rows.map(async (row) => {
      const sub = row.stripe_subscription_id;
      if (row.billing_paused_until || !sub || !row.entitlement_active || row.cancel_at_period_end)
        return;
      try {
        await keepPause(
          prisma,
          row,
          await Promise.race([stripe.retrieveSubscription(sub), tooSlow()]),
        );
      } catch (err) {
        logger.warn(
          `pause not read purchase=${row.id}: ${err instanceof Error ? err.name : 'unknown'}`,
        );
      }
    }),
  );
}
