import type { Logger } from '@nestjs/common';
import type { ClientPurchase, Prisma } from '@prisma/client';
import * as Sentry from '@sentry/node';
import {
  StripeConnectApiError,
  type StripeConnectApiService,
} from '../connect/stripe-connect-api.service';
import { MONEY_ALERTS_RUNBOOK } from '../observability/money-alert-fields';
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
// - A close that Stripe answers with an error waits for the next sweep, and the pass goes on to the
//   next payment. Only an outage ends a sweep: two payments in a row that Stripe cannot even read.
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
 * How long one key is used for a close. Stripe keeps its first answer to a key for at least 24
 * hours, a 500 included, so each sweep (every 15 minutes) asks under a new one. Asking twice does
 * no harm: Stripe refuses to cancel or expire a payment that has already ended.
 */
const CLOSE_KEY_BUCKET_MS = 15 * 60 * 1000;
/** Payments in a row that Stripe or our database could not read: an outage, so the sweep ends. */
const OUTAGE_AFTER = 2;
/** How long the sweep retries. */
const RETRY_WINDOW_MS = 3 * 24 * 60 * 60 * 1000;
const PAYMENTS_PER_SWEEP = 200;

interface Deps {
  prisma: PrismaService;
  stripe: StripeConnectApiService;
  logger: Logger;
}

/** Which table an id belongs to: a purchase, or a web pay page row. */
type PaymentKind = 'purchase' | 'web_checkout';

/** An open payment of the same buy, wherever it was started. */
interface Attempt {
  id: string;
  kind: PaymentKind;
  /** Stripe's id: a hosted checkout (cs_) or a PaymentIntent. */
  ref: string;
  end: () => Promise<unknown>;
}

/** One run over the payments: when it must end, and the failures in a row that end it early. */
interface Pass {
  deadlineAt?: number;
  outageAfter: number;
  unread: number;
}

type StripeSays = 'payable' | 'ended' | 'paid' | 'wait';

const isHosted = (ref: string) => ref.startsWith('cs_');
/** Stripe answered about this one payment: the next one can still be asked. Anything else is an outage. */
const isAnswer = (err: unknown) =>
  err instanceof StripeConnectApiError && [400, 402, 404, 409].includes(err.httpStatus);
const isOver = ({ deadlineAt, outageAfter, unread }: Pass) =>
  unread >= outageAfter || (deadlineAt !== undefined && Date.now() >= deadlineAt);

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
 * cancel only a payment it can cancel. A refused or lost cancel is read again: still 'payable'
 * is a failed close, for the next sweep. A payment Stripe does not know can never charge.
 */
async function endAtStripe(
  stripe: StripeConnectApiService,
  a: Attempt,
  failed: (err: unknown) => void,
): Promise<StripeSays> {
  try {
    const before = await read(stripe, a.ref);
    if (before !== 'payable') return before;
    const bucket = Math.floor(Date.now() / CLOSE_KEY_BUCKET_MS);
    const key = `close-attempt-${a.id}-t${bucket}`;
    try {
      if (isHosted(a.ref)) await stripe.expireCheckoutSession(a.ref, key);
      else await stripe.cancelPaymentIntent(a.ref, key);
      return 'ended';
    } catch (err) {
      const after = await read(stripe, a.ref);
      if (after === 'payable') failed(err);
      return after;
    }
  } catch (err) {
    if (isResourceMissing(err)) return 'ended';
    throw err;
  }
}

/** How the paid purchase was started. `web_email` is set only when that was the web form. */
interface Start {
  id: string;
  kind: PaymentKind;
  created_at: Date;
  web_email?: string;
}

/**
 * The paid purchase as an attempt: a web purchase is started by its web checkout row. Our server
 * writes the link itself: the conversion copies the row's PaymentIntent id (unique there) onto the
 * purchase, under a `guest_pi_` mark that no other path writes, in the transaction that makes the
 * account and marks the row converted. Without that row the purchase did not come from the web form.
 */
async function startOf(prisma: PrismaService, paid: ClientPurchase): Promise<Start> {
  if (paid.stripe_checkout_session_id.startsWith('guest_pi_') && paid.stripe_payment_intent_id) {
    const web = await prisma.guestCheckout.findUnique({
      where: { stripe_payment_intent_id: paid.stripe_payment_intent_id },
      select: { id: true, created_at: true, guest_email: true },
    });
    if (web) {
      const { id, created_at, guest_email } = web;
      return { id, created_at, kind: 'web_checkout', web_email: guest_email };
    }
  }
  return { id: paid.id, kind: 'purchase', created_at: paid.created_at };
}

async function reportPaidTwice(
  deps: Deps,
  purchaseId: string,
  { id: paidTwiceId, kind }: Pick<Attempt, 'id' | 'kind'>,
): Promise<void> {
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
    extra: {
      purchase_id: purchaseId,
      paid_twice_id: paidTwiceId,
      paid_twice_kind: kind,
      runbook: MONEY_ALERTS_RUNBOOK,
    },
  });
}

/** Both were open together and both are recorded paid here: the later one is one too many. */
async function reportOverlappingPayments(
  deps: Deps,
  paid: ClientPurchase,
  start: Start,
  recordedAt: Date,
): Promise<void> {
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
    const otherPurchase = { id: other.purchase_id, kind: 'purchase' as const };
    if (otherIsLater) await reportPaidTwice(deps, paid.id, otherPurchase);
    else await reportPaidTwice(deps, other.purchase_id, start);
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
    return [{ id: row.id, kind: 'purchase', ref, end }];
  });
}

/**
 * The web pay page. Its row names an email, not a client. A row with this client's email is theirs
 * when it was started after the account existed: the page asks for a code from that email first.
 * PAY-ONCE-3-BE: an older row is unproven, somebody may have typed another person's email, so a
 * payment in the app leaves it open. But when the paid purchase came from the web form itself, that
 * payment often made the account, and the form sent twice is older: then every open row with the
 * email of the paid form closes. A closed row's key is spent, as after any failed web payment.
 */
async function openWebPayments(
  prisma: PrismaService,
  paid: ClientPurchase,
  { web_email }: Start,
  recordedAt: Date,
): Promise<Attempt[]> {
  const client = await prisma.user.findUnique({
    where: { id: paid.client_user_id },
    select: { email: true, created_at: true },
  });
  const theirs: Prisma.GuestCheckoutWhereInput[] = [];
  if (client?.email) {
    const guest_email = client.email.toLowerCase().trim();
    theirs.push({ guest_email, created_at: { gt: client.created_at } });
  }
  if (web_email) theirs.push({ guest_email: web_email });
  if (theirs.length === 0) return [];
  const rows = await prisma.guestCheckout.findMany({
    where: {
      package_id: paid.package_id,
      OR: theirs,
      status: { in: OPEN_WEB },
      stripe_subscription_id: null,
      stripe_payment_intent_id: { startsWith: 'pi_' },
      created_at: { lt: recordedAt },
      expires_at: { gt: new Date() },
    },
    select: { id: true, stripe_payment_intent_id: true },
    orderBy: { created_at: 'desc' },
    take: ATTEMPTS_PER_PAYMENT,
  });
  return rows.map(({ id, stripe_payment_intent_id: ref }) => ({
    id,
    kind: 'web_checkout',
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
 * Right after a payment Stripe waits for our answer, so there no next one is started after 10
 * seconds, nor after the first that Stripe cannot read; a failed close alone does not end it. The
 * sweep does the rest. One that has started is finished: three calls at most, 10 seconds each.
 */
export async function closeOtherAttempts(
  deps: Deps,
  paid: ClientPurchase,
  pass: Pass = { deadlineAt: Date.now() + 10_000, outageAfter: 1, unread: 0 },
): Promise<void> {
  if (paid.status !== 'paid' || paid.billing_type !== 'one_time') return;
  if (paid.stripe_subscription_id || !(paid.amount_cents > 0)) return;
  const { prisma, stripe, logger } = deps;
  const deferred = (attempt: string, err: unknown) =>
    logger.warn(
      `${DEFERRED_CODE} purchase=${paid.id} attempt=${attempt} reason=${errorLabel(err)}; the settlement sweep retries`,
    );
  try {
    // The activation writes this row in the payment's own transaction; updated_at moves later.
    const activation = await prisma.purchaseFanout.findUnique({
      where: { purchase_id: paid.id },
      select: { created_at: true },
    });
    const recordedAt = activation?.created_at ?? paid.updated_at;
    const start = await startOf(prisma, paid);
    await reportOverlappingPayments(deps, paid, start, recordedAt);
    const attempts = [
      ...(await openPurchases(prisma, paid, recordedAt)),
      ...(await openWebPayments(prisma, paid, start, recordedAt)),
    ];
    for (const attempt of attempts) {
      if (isOver(pass)) return;
      try {
        const says = await endAtStripe(stripe, attempt, (err) => deferred(attempt.id, err));
        pass.unread = 0;
        if (says === 'ended') await attempt.end();
        else if (says === 'paid') await reportPaidTwice(deps, paid.id, attempt);
      } catch (err) {
        pass.unread = isAnswer(err) ? 0 : pass.unread + 1;
        deferred(attempt.id, err);
      }
    }
  } catch (err) {
    pass.unread += 1;
    deferred('none', err);
  }
}

/** The sweep: the same close for every one-time payment of the last days. Never throws. */
export async function retryCloseOtherAttempts(
  deps: Deps,
  now: Date,
  deadlineAt?: number,
): Promise<void> {
  const pass: Pass = { deadlineAt, outageAfter: OUTAGE_AFTER, unread: 0 };
  if (isOver(pass)) return;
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
      if (isOver(pass)) return;
      await closeOtherAttempts(deps, purchase, pass);
    }
  } catch (err) {
    deps.logger.warn(`${DEFERRED_CODE} sweep reason=${errorLabel(err)}; the next run retries`);
  }
}
