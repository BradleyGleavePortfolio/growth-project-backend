import type { Logger } from '@nestjs/common';
import type { ClientPurchase } from '@prisma/client';
import * as Sentry from '@sentry/node';
import {
  StripeConnectApiError,
  type StripeConnectApiService,
} from '../connect/stripe-connect-api.service';
import type { PrismaService } from '../prisma.service';
import { CLEARED_PAYMENT_SECRETS } from './admin-purchase.select';
import { errorLabel } from './error-label';
import { isResourceMissing, PAYABLE_PI_STATUSES } from './subscription-plan';

// TWO-SHEETS-BE (#ALM-E166): once a one-time package is paid, the client's other open payments for
// it close, so the same package open on two phones is never paid twice.
//
// - Runs after the payment is committed (PurchaseSplitHandlerService), after the coach's share is
//   handled. It never throws and never touches the paid purchase. The 15-minute settlement sweep
//   runs it again for recent payments, so an outage or a crash only delays it.
// - Only attempts of the same client, coach and package, started before the payment was recorded.
//   A later attempt is a second buy.
// - Stripe decides: a row ends only once Stripe says its payment can no longer charge.
// - Two payments that both went through are reported once, for a person to refund. No refund here.

export const PAID_TWICE_CODE = 'ONE_TIME_PAID_TWICE';
const DEFERRED_CODE = 'CLOSE_OTHER_ATTEMPT_DEFERRED';
/** DripResolverMarker purpose: one alert per payment that was one too many. */
const PAID_TWICE_MARKER = 'one_time_paid_twice';

/** An unpaid app attempt: 'payment_failed' stays payable on the same payment. */
const OPEN_PURCHASE = ['pending', 'payment_failed'];
/** Web pay page rows whose payment can still go through (PAYMENT_CLAIMABLE_STATUSES there). */
const OPEN_WEB = ['pending', 'failed', 'conversion_failed_terminal'];
const ATTEMPTS_PER_PAYMENT = 20;

/**
 * How long the sweep retries. Longer than the 24 hours Stripe keeps an answer for an idempotency
 * key, so a saved error is not the last word.
 */
const RETRY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const PAYMENTS_PER_SWEEP = 200;

interface Deps {
  prisma: PrismaService;
  stripe: StripeConnectApiService;
  logger: Logger;
}

/** An open payment of the same buy, wherever it was started. */
interface Attempt {
  id: string;
  /** Stripe's id: a hosted checkout (cs_) or a PaymentIntent. */
  ref: string;
  end: () => Promise<unknown>;
}

type StripeSays = 'payable' | 'ended' | 'paid' | 'wait';

const isHosted = (ref: string) => ref.startsWith('cs_');
/** Stripe answered about this one payment: the next one can still be asked. Anything else is an outage. */
const isAnswer = (err: unknown) =>
  err instanceof StripeConnectApiError && [400, 402, 404, 409].includes(err.httpStatus);
const isPast = (deadlineAt?: number) => deadlineAt !== undefined && Date.now() >= deadlineAt;

async function read(stripe: StripeConnectApiService, ref: string): Promise<StripeSays> {
  if (isHosted(ref)) {
    const session = await stripe.retrieveCheckoutSession(ref);
    if (session.status === 'open') return 'payable';
    if (session.status === 'expired') return 'ended';
    return session.payment_status === 'paid' ? 'paid' : 'wait';
  }
  const { status } = await stripe.retrievePaymentIntent(ref);
  if (status === 'canceled') return 'ended';
  if (status === 'succeeded') return 'paid';
  return typeof status === 'string' && PAYABLE_PI_STATUSES.has(status) ? 'payable' : 'wait';
}

/**
 * End one payment at Stripe and say where it stands. It is read first, so Stripe is asked to
 * cancel only a payment it can cancel (it saves a refusal under the key). A refused or lost
 * cancel is read again. A payment Stripe does not know can never charge.
 */
async function endAtStripe(stripe: StripeConnectApiService, a: Attempt): Promise<StripeSays> {
  try {
    const before = await read(stripe, a.ref);
    if (before !== 'payable') return before;
    const key = `close-attempt-${a.id}`;
    try {
      if (isHosted(a.ref)) await stripe.expireCheckoutSession(a.ref, key);
      else await stripe.cancelPaymentIntent(a.ref, key);
      return 'ended';
    } catch (err) {
      const after = await read(stripe, a.ref);
      if (after === 'payable') throw err;
      return after;
    }
  } catch (err) {
    if (isResourceMissing(err)) return 'ended';
    throw err;
  }
}

/** The paid purchase as an attempt: a web purchase is started by its web checkout row. */
async function startOf(prisma: PrismaService, paid: ClientPurchase) {
  if (paid.stripe_checkout_session_id.startsWith('guest_pi_') && paid.stripe_payment_intent_id) {
    const web = await prisma.guestCheckout.findUnique({
      where: { stripe_payment_intent_id: paid.stripe_payment_intent_id },
      select: { id: true, created_at: true },
    });
    if (web) return web;
  }
  return { id: paid.id, created_at: paid.created_at };
}

async function reportPaidTwice(deps: Deps, purchaseId: string, paidTwiceId: string): Promise<void> {
  const claimed = await deps.prisma.dripResolverMarker.createMany({
    data: [{ purpose: PAID_TWICE_MARKER, purchase_id: paidTwiceId, content_id: '-' }],
    skipDuplicates: true,
  });
  if (claimed.count === 0) return;
  deps.logger.error(
    `${PAID_TWICE_CODE} alert=true purchase=${purchaseId} paid_twice=${paidTwiceId}`,
  );
  Sentry.captureMessage('one-time package paid twice', {
    level: 'error',
    fingerprint: ['one-time-paid-twice', paidTwiceId],
    tags: { code: PAID_TWICE_CODE },
    extra: { purchase_id: purchaseId, paid_twice_id: paidTwiceId },
  });
}

/** Both were open together and both are recorded paid here: the later one is one too many. */
async function reportOverlappingPayments(
  deps: Deps,
  paid: ClientPurchase,
  recordedAt: Date,
): Promise<void> {
  const start = await startOf(deps.prisma, paid);
  const others = await deps.prisma.purchaseFanout.findMany({
    where: {
      created_at: { gt: start.created_at },
      purchase: {
        client_user_id: paid.client_user_id,
        coach_user_id: paid.coach_user_id,
        package_id: paid.package_id,
        id: { not: paid.id },
        status: 'paid',
        billing_type: 'one_time',
        stripe_subscription_id: null,
        amount_cents: { gt: 0 },
        created_at: { lt: recordedAt },
      },
    },
    select: { purchase_id: true, created_at: true },
    take: ATTEMPTS_PER_PAYMENT,
  });
  for (const other of others) {
    const gap = other.created_at.getTime() - recordedAt.getTime();
    const otherIsLater = gap > 0 || (gap === 0 && other.purchase_id > paid.id);
    if (otherIsLater) await reportPaidTwice(deps, paid.id, other.purchase_id);
    else await reportPaidTwice(deps, other.purchase_id, start.id);
  }
}

/** Card sheets and hosted checkouts. One still being set up has no Stripe id yet: the sweep. */
async function openPurchases(
  prisma: PrismaService,
  paid: ClientPurchase,
  recordedAt: Date,
): Promise<Attempt[]> {
  const rows = await prisma.clientPurchase.findMany({
    where: {
      client_user_id: paid.client_user_id,
      coach_user_id: paid.coach_user_id,
      package_id: paid.package_id,
      id: { not: paid.id },
      status: { in: OPEN_PURCHASE },
      entitlement_active: false,
      billing_type: 'one_time',
      stripe_subscription_id: null,
      created_at: { lt: recordedAt },
    },
    select: { id: true, stripe_checkout_session_id: true, stripe_payment_intent_id: true },
    orderBy: { created_at: 'desc' },
    take: ATTEMPTS_PER_PAYMENT,
  });
  return rows.flatMap((row) => {
    const session = row.stripe_checkout_session_id;
    const ref = isHosted(session) ? session : row.stripe_payment_intent_id;
    if (!ref) return [];
    const end = () =>
      prisma.clientPurchase.updateMany({
        where: {
          id: row.id,
          status: { in: OPEN_PURCHASE },
          entitlement_active: false,
          stripe_checkout_session_id: session,
        },
        data: { status: 'expired', entitlement_active: false, ...CLEARED_PAYMENT_SECRETS },
      });
    return [{ id: row.id, ref, end }];
  });
}

/**
 * The web pay page. Its row names an email, not a client: only a row with this client's email,
 * started when the account already existed, is theirs (the page asks for a code from the account's
 * email first). A closed row's key is spent, as after any failed web payment.
 */
async function openWebPayments(
  prisma: PrismaService,
  paid: ClientPurchase,
  recordedAt: Date,
): Promise<Attempt[]> {
  const client = await prisma.user.findUnique({
    where: { id: paid.client_user_id },
    select: { email: true, created_at: true },
  });
  if (!client?.email) return [];
  const rows = await prisma.guestCheckout.findMany({
    where: {
      package_id: paid.package_id,
      guest_email: client.email.toLowerCase().trim(),
      status: { in: OPEN_WEB },
      stripe_subscription_id: null,
      stripe_payment_intent_id: { startsWith: 'pi_' },
      created_at: { gt: client.created_at, lt: recordedAt },
      expires_at: { gt: new Date() },
    },
    select: { id: true, stripe_payment_intent_id: true },
    orderBy: { created_at: 'desc' },
    take: ATTEMPTS_PER_PAYMENT,
  });
  return rows.map(({ id, stripe_payment_intent_id: ref }) => ({
    id,
    ref,
    end: () =>
      prisma.guestCheckout.updateMany({
        where: { id, status: { in: OPEN_WEB } },
        data: { status: 'failed', expires_at: new Date() },
      }),
  }));
}

/**
 * Close the other open payments of a one-time purchase that was just recorded paid. Never throws.
 * Returns false when Stripe or the database did not answer, so a sweep stops there.
 */
export async function closeOtherAttempts(
  deps: Deps,
  paid: ClientPurchase,
  deadlineAt?: number,
): Promise<boolean> {
  if (paid.status !== 'paid' || paid.billing_type !== 'one_time') return true;
  if (paid.stripe_subscription_id || !(paid.amount_cents > 0)) return true;
  const { prisma, stripe, logger } = deps;
  const deferred = (attempt: string, err: unknown) =>
    logger.warn(
      `${DEFERRED_CODE} purchase=${paid.id} attempt=${attempt} reason=${errorLabel(err)}; the settlement sweep retries`,
    );
  let at = 'none';
  try {
    // The activation writes this row in the payment's own transaction; updated_at moves later.
    const activation = await prisma.purchaseFanout.findUnique({
      where: { purchase_id: paid.id },
      select: { created_at: true },
    });
    const recordedAt = activation?.created_at ?? paid.updated_at;
    await reportOverlappingPayments(deps, paid, recordedAt);
    const attempts = [
      ...(await openPurchases(prisma, paid, recordedAt)),
      ...(await openWebPayments(prisma, paid, recordedAt)),
    ];
    for (const attempt of attempts) {
      if (isPast(deadlineAt)) return true;
      at = attempt.id;
      try {
        const says = await endAtStripe(stripe, attempt);
        if (says === 'ended') await attempt.end();
        else if (says === 'paid') await reportPaidTwice(deps, paid.id, attempt.id);
      } catch (err) {
        if (!isAnswer(err)) throw err;
        deferred(at, err);
      }
    }
    return true;
  } catch (err) {
    deferred(at, err);
    return false;
  }
}

/** The sweep: the same close for every one-time payment of the last days. Never throws. */
export async function retryCloseOtherAttempts(
  deps: Deps,
  now: Date,
  deadlineAt?: number,
): Promise<void> {
  if (isPast(deadlineAt)) return;
  try {
    const recent = await deps.prisma.purchaseFanout.findMany({
      where: {
        created_at: { gt: new Date(now.getTime() - RETRY_WINDOW_MS) },
        purchase: {
          status: 'paid',
          billing_type: 'one_time',
          stripe_subscription_id: null,
          amount_cents: { gt: 0 },
        },
      },
      include: { purchase: true },
      orderBy: { created_at: 'desc' },
      take: PAYMENTS_PER_SWEEP,
    });
    for (const { purchase } of recent) {
      if (isPast(deadlineAt)) return;
      if (!(await closeOtherAttempts(deps, purchase, deadlineAt))) return;
    }
  } catch (err) {
    deps.logger.warn(`${DEFERRED_CODE} sweep reason=${errorLabel(err)}; the next run retries`);
  }
}
