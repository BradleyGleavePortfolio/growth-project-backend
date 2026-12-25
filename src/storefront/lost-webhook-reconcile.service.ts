import { Injectable, Logger } from '@nestjs/common';
import { Cron, CronExpression } from '@nestjs/schedule';
import { PrismaService } from '../prisma.service';
import { StripeConnectApiService } from '../connect/stripe-connect-api.service';
import { GuestCheckoutService, isGuestTrialIntent } from './guest-checkout.service';
import { reportPaidNoAccount, STRIPE_UNREAD } from './paid-no-account-alert';

// r48 #2 — lost-webhook reconciler.
//
// Failure mode: Stripe fires payment_intent.succeeded but the webhook
// never reaches us (Stripe outage, our outage, Fly drain, infra hiccup).
// Without this poller a guest pays, never gets provisioned, and the
// row sits in 'pending' until expires_at flips it to 'failed' — refund
// is the only recourse.
//
// Mitigation: every minute, scan GuestCheckouts in 'pending' that are
// older than INTENT_GRACE_MS (so we don't poll a freshly-minted PI),
// ordered by last_reconciled_at NULLS FIRST so the most-stale rows are
// picked up first.  For each, call stripe.paymentIntents.retrieve.  If
// Stripe says 'succeeded', invoke the same code path the webhook would
// have ((guestCheckout.handlePaymentSucceeded). Cap at
// MAX_RECONCILE_ATTEMPTS polls (5 min worth at 10s repeats; we run at
// 1-minute cron cadence so 5 attempts = ~5 min) — past that flip to
// 'conversion_failed_terminal' (semantically: this guest never
// converted and we're giving up). Nobody is told when Stripe showed no
// payment; when the last look could not read Stripe, the buyer may have
// paid, and a person at TGP hears of it (WEB_PAID_NO_ACCOUNT).
//
// Cancellation: a row that flips to 'paid'/'converted' via webhook
// is no longer matched by the WHERE status='pending' filter on the
// next tick.  The reconcile_attempts counter stays for audit but no
// further polling happens.

// How fresh a row must be before we start polling. A genuine webhook
// usually arrives in < 10s; below this threshold the poller does
// nothing and the webhook handler owns the row.
const INTENT_GRACE_MS = 30_000;
// Bound per-tick batch so a backlog doesn't monopolise Stripe API quota.
const BATCH_SIZE = 25;
// Hard cap on poll attempts per row before declaring a lost cause.
const MAX_RECONCILE_ATTEMPTS = 5;

@Injectable()
export class LostWebhookReconcileService {
  private readonly logger = new Logger(LostWebhookReconcileService.name);

  constructor(
    private readonly prisma: PrismaService,
    private readonly stripe: StripeConnectApiService,
    private readonly guestCheckout: GuestCheckoutService,
  ) {}

  // EVERY_MINUTE matches the cadence used by GuestCheckoutReconciliationService.
  // The spec called for "every 10s" via BullMQ; we don't ship BullMQ so we
  // run on the cron and accept the up-to-60s extra latency on a lost
  // webhook (still way inside Stripe's retry window).
  @Cron(CronExpression.EVERY_MINUTE, { name: 'checkout-lost-webhook-reconcile' })
  async run(): Promise<void> {
    if (process.env.NODE_ENV === 'test') return;
    if (process.env.CHECKOUT_RECONCILE_DISABLED === 'true') return;
    try {
      const processed = await this.runOnce();
      if (processed > 0) {
        this.logger.log(`lost-webhook-reconcile: processed ${processed} rows`);
      }
    } catch (err) {
      this.logger.error(
        `lost-webhook-reconcile tick failed: ${err instanceof Error ? err.message : 'unknown'}`,
      );
    }
  }

  /**
   * Exposed for tests + ops "drain" tooling. Returns the number of
   * rows that observed a state change (succeeded reconciled OR moved
   * to conversion_failed_terminal); rows that polled-but-stayed-pending count
   * as zero so the log line reflects work actually done.
   */
  async runOnce(now: Date = new Date()): Promise<number> {
    const cutoff = new Date(now.getTime() - INTENT_GRACE_MS);
    const rows = await this.prisma.guestCheckout.findMany({
      where: {
        status: 'pending',
        created_at: { lt: cutoff },
        // Skip rows whose PI id is the synthetic `pending_<idem>` sentinel
        // — they never made it to Stripe so polling Stripe would 404.
        stripe_payment_intent_id: { not: { startsWith: 'pending_' } },
      },
      orderBy: [{ last_reconciled_at: { sort: 'asc', nulls: 'first' } }, { created_at: 'asc' }],
      take: BATCH_SIZE,
    });
    let stateChanges = 0;
    for (const row of rows) {
      try {
        const changed = await this.reconcileOne(
          row.id,
          row.stripe_payment_intent_id,
          row.stripe_subscription_id,
        );
        if (changed) stateChanges += 1;
      } catch (err) {
        this.logger.error(
          `reconcileOne ${row.id} crashed: ${err instanceof Error ? err.message : 'unknown'}`,
        );
      }
    }
    return stateChanges;
  }

  // FR-1199 — the ending's one email; a mail failure never fails the poll.
  private async openTrialEndMail(checkoutId: string): Promise<void> {
    try {
      await this.guestCheckout.sendOutcomeMail(checkoutId, { opening: true });
    } catch (err) {
      this.logger.error(
        `lost-webhook-reconcile: outcome email for ${checkoutId} crashed (tag=${err instanceof Error ? err.name : 'unknown'})`,
      );
    }
  }

  // FR-1199R2B (LS-1199R2 B1, LO-1199R2 C1) — TW-F1 says the trial was not
  // started, so the attempt is made final before it goes out: the row's
  // checkout window is closed in the same write that ends it, so no later
  // setup_intent.succeeded can claim it, convert it or lift the trial end
  // (the create-time end then stops any charge), and a card save Stripe
  // can still cancel is cancelled first. A save still processing at Stripe
  // cannot be cancelled; the closed window alone makes it final. If Stripe
  // cannot be read or the cancel fails (the save may have just gone
  // through), the row stays pending and the next tick looks again.
  // LO-1199R2 B1: a declined card (requires_payment_method) was already
  // shown the decline on the pay page, and the buyer may have started the
  // trial with another card (a new row), so it ends with no email and is
  // left claimable.
  private async endTrialAtCap(
    checkoutId: string,
    setupIntentId: string,
    attempts: number,
  ): Promise<boolean> {
    let siStatus: unknown;
    try {
      siStatus = (await this.stripe.retrieveSetupIntent(setupIntentId)).status;
    } catch (err) {
      this.logger.warn(
        `lost-webhook-reconcile: Stripe SetupIntent retrieve failed at the cap for ${setupIntentId} (tag=${
          err instanceof Error ? err.name : 'unknown'
        })`,
      );
      return false;
    }
    if (siStatus === 'succeeded') {
      await this.guestCheckout.handlePaymentSucceeded(setupIntentId);
      return true;
    }
    const ended = siStatus !== 'requires_payment_method';
    if (siStatus === 'requires_action' || siStatus === 'requires_confirmation') {
      try {
        await this.stripe.cancelSetupIntent(setupIntentId, `guest-trial-end:${checkoutId}`);
      } catch (err) {
        this.logger.warn(
          `lost-webhook-reconcile: SetupIntent cancel failed at the cap for ${setupIntentId} (tag=${
            err instanceof Error ? err.name : 'unknown'
          }); polling again`,
        );
        return false;
      }
    }
    const moved = await this.prisma.guestCheckout.updateMany({
      where: { id: checkoutId, status: 'pending' },
      data: ended
        ? { status: 'conversion_failed_terminal', expires_at: new Date() }
        : { status: 'conversion_failed_terminal' },
    });
    if (moved.count > 0 && ended) await this.openTrialEndMail(checkoutId);
    this.logger.warn(
      `lost-webhook-reconcile: bailing out on ${checkoutId} after ${attempts} attempts (card save ${
        ended ? 'closed' : 'declined'
      })`,
    );
    return true;
  }

  /**
   * Keeps on the row if this look could read Stripe: at the cap the last one decides who hears of
   * it. On the row, because two machines can look at it in the same minute.
   */
  private async noteLook(checkoutId: string, before: string | null, unread: boolean) {
    if (unread === (before === STRIPE_UNREAD)) return;
    await this.prisma.guestCheckout.updateMany({
      where: { id: checkoutId, status: 'pending' },
      data: { last_error: unread ? STRIPE_UNREAD : null },
    });
  }

  private async reconcileOne(
    checkoutId: string,
    paymentIntentId: string,
    subscriptionId: string | null,
  ): Promise<boolean> {
    // Atomic increment + read-back so two parallel workers don't double-poll.
    const claimed = await this.prisma.guestCheckout.update({
      where: { id: checkoutId },
      data: {
        last_reconciled_at: new Date(),
        reconcile_attempts: { increment: 1 },
      },
      select: { reconcile_attempts: true, status: true, last_error: true },
    });

    // Status may have moved between findMany and update (webhook landed
    // in the meantime).  If it's no longer pending, do nothing.
    if (claimed.status !== 'pending') return false;

    if (claimed.reconcile_attempts > MAX_RECONCILE_ATTEMPTS) {
      if (isGuestTrialIntent(paymentIntentId)) {
        return this.endTrialAtCap(checkoutId, paymentIntentId, claimed.reconcile_attempts);
      }
      // Bail out: stamp a terminal state so this row is no longer
      // picked up. A late payment_intent.succeeded still takes it up again.
      //
      // A279-P1-1: was 'reconcile_failed' — not in GuestCheckout_status_check
      // nor in GUEST_CHECKOUT_STATUSES, so Postgres raised 23514, the
      // surrounding try/catch swallowed it, the row stayed 'pending', and
      // the cron polled Stripe every minute burning API quota. Reusing the
      // existing valid terminal status preserves the intent (operator
      // intervention required) with zero schema change.
      const moved = await this.prisma.guestCheckout.updateMany({
        where: { id: checkoutId, status: 'pending' },
        data: { status: 'conversion_failed_terminal' },
      });
      // A paid (not trial) row: no outcome email (web trials end above).
      if (moved.count > 0) await this.openTrialEndMail(checkoutId);
      if (moved.count > 0 && claimed.last_error === STRIPE_UNREAD) {
        const { prisma, logger } = this;
        await reportPaidNoAccount({ prisma, logger }, checkoutId, STRIPE_UNREAD);
      }
      this.logger.warn(
        `lost-webhook-reconcile: bailing out on ${checkoutId} after ${claimed.reconcile_attempts} attempts`,
      );
      return true;
    }

    // GC-3 — a web trial's row holds its SetupIntent: the card saved is what
    // converts it (the subscription is trialing from the start, so its
    // status proves nothing). Same claim as setup_intent.succeeded.
    if (isGuestTrialIntent(paymentIntentId)) {
      let siStatus: unknown;
      try {
        siStatus = (await this.stripe.retrieveSetupIntent(paymentIntentId)).status;
      } catch (err) {
        this.logger.warn(
          `lost-webhook-reconcile: Stripe SetupIntent retrieve failed for ${paymentIntentId} (tag=${
            err instanceof Error ? err.name : 'unknown'
          })`,
        );
        return false;
      }
      if (siStatus === 'succeeded') {
        await this.guestCheckout.handlePaymentSucceeded(paymentIntentId);
        return true;
      }
      if (siStatus === 'canceled') {
        const moved = await this.prisma.guestCheckout.updateMany({
          where: { id: checkoutId, status: 'pending' },
          data: { status: 'failed' },
        });
        // FR-1199 (LS-1199 B1): a cancelled card save gets TW-F1.
        if (moved.count > 0) await this.openTrialEndMail(checkoutId);
        return true;
      }
      return false;
    }

    // Poll Stripe.  retrievePaymentIntent has an AbortController(10s)
    // wired so a hung Stripe cannot stall the tick.  The signature
    // returns an open record (`[k: string]: unknown`) so we narrow
    // `status` out via a cast — adding `status` to the upstream type
    // would touch every retrievePaymentIntent caller for no real win.
    let piStatus: string | null = null;
    try {
      const pi = await this.stripe.retrievePaymentIntent(paymentIntentId);
      const raw = (pi as Record<string, unknown>).status;
      piStatus = typeof raw === 'string' ? raw : null;
    } catch (err) {
      // Network blip / 5xx — keep status=pending and try again next tick.
      this.logger.warn(
        `lost-webhook-reconcile: Stripe retrieve failed for ${paymentIntentId}: ${
          err instanceof Error ? err.message : 'unknown'
        }`,
      );
      await this.noteLook(checkoutId, claimed.last_error, true);
      return false;
    }

    if (piStatus === 'succeeded') {
      // Same code path as the webhook handler — handlePaymentSucceeded
      // takes the PI id, claims the row pending→paid, and runs the
      // convertGuestToUser flow inline.
      await this.guestCheckout.handlePaymentSucceeded(paymentIntentId);
      return true;
    }
    if (piStatus === 'canceled' || piStatus === 'requires_payment_method') {
      // PR-14 R2 P1-2 — for recurring guests, the first-invoice PI can
      // transition to requires_payment_method *after* a successful
      // initial charge in some edge flows (e.g. 3DS challenge declined
      // and the buyer re-attempted; Stripe sometimes leaves the older PI
      // in requires_payment_method while a new one took the payment). If
      // a subscription id is present, ask Stripe whether the subscription
      // is `active` — if so, the guest really did pay and we should
      // convert against the subscription's current paying PI rather than
      // declaring failure on a stale PI.
      if (subscriptionId) {
        try {
          const sub = await this.stripe.retrieveSubscription(subscriptionId);
          const subStatus = (sub as { status?: string }).status;
          if (subStatus === 'active' || subStatus === 'trialing') {
            // The subscription is paying. Run the conversion against the
            // sentinel's persisted PI id — handlePaymentSucceeded is
            // idempotent on pending→paid so a duplicate fire is a no-op.
            await this.guestCheckout.handlePaymentSucceeded(paymentIntentId);
            return true;
          }
        } catch (err) {
          this.logger.warn(
            `lost-webhook-reconcile: subscription status check failed for sub=${subscriptionId} on row ${checkoutId}: ${
              err instanceof Error ? err.message : 'unknown'
            }`,
          );
          // Fall through to the default "PI dead" path; the next tick
          // will re-poll. We do NOT flip to 'failed' on a Stripe lookup
          // error — that's a transient signal.
          await this.noteLook(checkoutId, claimed.last_error, true);
          return false;
        }
      }
      // PI is dead on Stripe's side — flip the row so we stop polling.
      await this.prisma.guestCheckout.updateMany({
        where: { id: checkoutId, status: 'pending' },
        data: { status: 'failed' },
      });
      return true;
    }
    // PR-14 R2 P1-2 — even when PI status is "requires_action" /
    // "requires_confirmation" / "processing", the subscription may have
    // ALREADY transitioned to `active` (Stripe's bookkeeping can lag the
    // PI relative to the subscription on certain card networks). Check
    // the subscription on every recurring tick so we don't keep a
    // genuinely-paying guest stuck in pending until MAX_RECONCILE_ATTEMPTS.
    let unread = false;
    if (subscriptionId) {
      try {
        const sub = await this.stripe.retrieveSubscription(subscriptionId);
        const subStatus = (sub as { status?: string }).status;
        if (subStatus === 'active' || subStatus === 'trialing') {
          await this.guestCheckout.handlePaymentSucceeded(paymentIntentId);
          return true;
        }
      } catch (err) {
        this.logger.warn(
          `lost-webhook-reconcile: subscription status check failed for sub=${subscriptionId} on row ${checkoutId}: ${
            err instanceof Error ? err.message : 'unknown'
          }`,
        );
        unread = true;
      }
    }
    await this.noteLook(checkoutId, claimed.last_error, unread);
    // requires_action / requires_confirmation / processing — leave it
    // alone, the guest is mid-flow.  Counter increments on every poll;
    // a stuck PI eventually hits MAX_RECONCILE_ATTEMPTS.
    return false;
  }
}
