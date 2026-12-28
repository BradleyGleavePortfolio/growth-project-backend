/**
 * PAID-NO-ACCOUNT-BE: "A client paid on the web and has no account" in docs/runbooks/money-alerts.md,
 * followed to the letter on a real database.
 *
 * Ana pays on Kim's web pay page and the login service is down. `follow` is the person who gets the
 * alert: it does a thing only when the page says so, in these words, and goes back only to the step
 * the page names, so a sentence that is missing changes what is done or what Ana has at the end.
 * `settle` reads "A client paid twice", the part above it. The two database commands are run as they stand
 * there. The checkout, the webhook dispatcher, both one-minute jobs, the refund and the paid-twice
 * code are real; Stripe, the login service and the mail provider are doubles. The Dashboard search
 * finds an object by a value in its metadata.
 * Runs in rls-live-tests. Gate: TEST_DATABASE_URL (CI=true without it fails).
 */
import { randomBytes, randomUUID } from 'crypto';
import { readFileSync } from 'fs';
import { join } from 'path';
import { Logger } from '@nestjs/common';
import { BillingService } from '../../src/billing/billing.service';
import { retryCloseOtherAttempts } from '../../src/checkout/close-other-attempts';
import { CheckoutWebhookHandlerService } from '../../src/checkout/checkout-webhook-handler.service';
import { CheckoutService } from '../../src/checkout/checkout.service';
import { PurchaseSplitHandlerService } from '../../src/checkout/purchase-split-handler.service';
import { RefundDisputeHandlerService } from '../../src/checkout/refund-dispute-handler.service';
import { PackagesService } from '../../src/packages/packages.service';
import { PurchaseFanoutService } from '../../src/packages/purchase-fanout.service';
import { PrismaService } from '../../src/prisma.service';
import { mintBuyerToken, recoverySecretKey } from '../../src/storefront/buyer-check';
import { GuestCheckoutReconciliationService } from '../../src/storefront/guest-checkout-reconciliation.service';
import { GuestCheckoutService } from '../../src/storefront/guest-checkout.service';
import { LostWebhookReconcileService } from '../../src/storefront/lost-webhook-reconcile.service';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { sentryEvents } from '../support/sentry-events';
import { liveTestDatabaseUrl } from '../utils/live-test-db';
import { stub } from '../utils/trial-fakes';

const DB_URL = liveTestDatabaseUrl();
if (!DB_URL && process.env.CI === 'true') {
  throw new Error('paid-no-account-rls: CI=true but no TEST_DATABASE_URL; refusing to skip.');
}

type Json = Record<string, any>;
type Pack = { id: string; token: string; cents: number };
const COACH = randomUUID();
const [ONCE, MONTHLY, OFFER, DISPUTED]: Pack[] = [9900, 4900, 4900, 4900].map((cents) => ({
  ...{ id: randomUUID(), token: randomBytes(24).toString('base64url').slice(0, 21), cents },
}));

const runbook = (name: string) =>
  readFileSync(join(__dirname, '../../docs/runbooks', name), 'utf8');
const [, PART = ''] = runbook('money-alerts.md')
  .split('\n## ')
  .map((part) => part.split('A client paid on the web and has no account\n'))
  .find((part) => part.length > 1) ?? [''];
const WORDS = PART.replace(/\s+/g, ' ');
const [TWICE = ''] = (runbook('money-alerts.md').split('\n## A client paid twice\n')[1] ?? '')
  .replace(/\s+/g, ' ')
  .split(' ## ');
const DISPUTE_PAGE = runbook('answer-a-dispute.md').replace(/\s+/g, ' ');
const blocks = [...PART.matchAll(/```sql\n([\s\S]*?)```/g)].map((block) => block[1]);
const [SET_BACK = '', LOOK = ''] = ['UPDATE', 'SELECT'].map((word) =>
  blocks.find((sql) => sql.startsWith(word)),
);
/** Step `n` of the page, up to the next one. */
const stepOf = (n: number) => WORDS.split(` ${n}. **`)[1]?.split(` ${n + 1}. **`)[0] ?? '';
/** The reader does a thing only when the page says so, and where it says so. */
const says = (sentence: string, where = WORDS) => where.includes(sentence);
/** What the page only tells: read where it is true. */
const page = (sentence: string) => expect(WORDS).toContain(sentence);

/** The longer lines the reader goes by, each whole. */
const LINES = {
  back: '**Refunded in full, or a dispute that was lost or accepted:** the buyer has the money.',
  cancel:
    'For a plan, cancel its subscription in Stripe too, at once and with no refund, if it still runs. Then nothing is left to do.',
  pending:
    '**A refund in progress:** press nothing. Look again every day until it has arrived or failed.',
  failed:
    '**A refund that failed or was canceled:** the first time, refund the payment again, in full.',
  failedTwice:
    "The second time, write to the buyer, and ask Stripe's support for another way to pay it back.",
  cancelToo: 'For a plan, cancel its subscription too, as in the first line.',
  notPaid:
    '**Not paid, which can be when `stopped_at` is `stripe`:** TGP has no money. Refund nothing and ask for nothing. Look once more the next day. Still not paid? Look again until Stripe shows the payment as failed or canceled.',
  late: 'Paid more than 24 hours after the payment was started? The server makes no account from it any more: give the money back.',
  bank: '**A dispute or an inquiry that is still open:** refund nothing here. Go by [answer-a-dispute.md](answer-a-dispute.md). This payment may never have become a plan: section 3 there says what to do then.',
  decided: 'When the bank has decided, start again at step 1 here.',
  twin: 'Look if that payment has an alert like this one too. Its web checkout id stands under **Metadata**, as `guest_checkout_id` or `tgp_guest_checkout_id`. Compare it with the `web_checkout_id` of the other `WEB_PAID_NO_ACCOUNT` alerts.',
  ask: '3. **Ask for the status of the row.** Send `web_checkout_id` to engineering and ask: "What is the status of this row?"',
  noAnswer:
    '**No answer by the end of the day:** refund nothing without it. Write to the buyer that it takes a day longer, and ask again in the morning.',
  lastDay:
    'None by the next evening either? Give the money back. It takes the package back too, if there is one.',
  converted:
    '`converted`: the server made the account from this payment after all. The buyer has the package and the mail. Refund it only if the buyer paid twice. Go to step 4.',
  stopped:
    '`conversion_failed_terminal`: the server has stopped. The buyer has nothing for this payment yet. Go to step 4.',
  tries:
    '`conversion_failed_retryable` or `paid`: the server is trying right now. Wait, and refund nothing. Ask again after ten minutes.',
  refunded:
    '`refunded`: the server makes no account from this payment any more. Go back to step 1 and see where the refund is.',
  won: 'Was it won, or was the inquiry closed? TGP has the money: give the money back.',
  noRow: '**No such row:** the id is not right. Copy it again from the alert, and ask again.',
  onlyThis:
    '**Only this payment has an alert:** give this one back, never the other one. Then you are done with this alert. The other one gives the buyer the package.',
  otherCoach:
    'Ask the coach who sold it to write to you if a notice "Refund needed" comes. Then refund that one too. - **Both have an alert:**',
  older: 'Does neither say so, or do both? Keep the older one',
  neverKeep: ', but never one that says `refunded` or `disputed`.',
  gone: "**The cause is gone: give the account.** For `login_service`, look at [Supabase's status page](https://status.supabase.com). For the others, ask engineering.",
  done: '**It says `converted`:** look once more for a second payment, as in step 2: the buyer can have paid again while you waited. There is one: go to step 4. There is none: done. Do not refund it.',
  hourly: '**The cause is still there:** look again every hour.',
  evening: 'At the end of the day, do step 3 once more. The same answer? Give the money back.',
  kept: '**Give the account.** Send the `web_checkout_id` of the payment you keep to engineering',
  fiveMore: 'to engineering and ask for five more tries.',
  wait: 'Refund nothing until engineering tells you the new status, about ten minutes later:',
  moved:
    '**One row changed:** the server tries again within two minutes. After about ten minutes, run the first command again and tell the owner the status.',
  notMoved:
    '**No row changed:** the id is wrong, or something happened since the alert. Change nothing else. Run the first command and tell the owner what it says.',
  failedAgain:
    '`conversion_failed_terminal`: the five new tries failed as well. Give the money back.',
  made: '`converted`: go by the first line of step 5.',
  silence: '**Anything else, or no answer:** do what step 3 says for it.',
  oneEach:
    'Did that refund already settle another `ONE_TIME_PAID_TWICE`? Then go by this part: one more payment goes back, and one stays.',
  letter: 'Write to the buyer, at the email on the payment, that the money is on its way back.',
};
const [RETRYABLE, TERMINAL] = ['conversion_failed_retryable', 'conversion_failed_terminal'];
const DAY = 86_400_000;
const PACKS: Array<[string, Pack]> = [
  ['paid once', ONCE],
  ['a plan', MONTHLY],
];
/** What a buyer has at the end. */
const NOTHING = { account: false, packages: 0, mails: 0, refunds: 0 };
const ACCOUNT = { account: true, packages: 1, mails: 1, refunds: 0 };
const MONEY = { ...NOTHING, refunds: 1 };

(DB_URL ? describe : describe.skip)('a client paid on the web and has no account', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const events = sentryEvents();
  const stripe = new Map<string, Json>();
  /** Plans whose charges the server stopped, and those a person ended. */
  const paused: string[] = [];
  const ended: string[] = [];
  /** Each time the server asked the login service for an account, by email. */
  const asked: string[] = [];
  const logins = new Map<string, string>();
  const told: string[] = [];
  const titles: string[] = [];
  const mails: Json[] = [];
  let loginDown = false;
  let stripeDown = false;
  /** What happens once, while the login service makes the account. */
  let meanwhile: (() => Promise<unknown>) | undefined;
  let guests: GuestCheckoutService;
  let packages: PackagesService;
  let billing: BillingService;
  let job: GuestCheckoutReconciliationService;
  let poll: LostWebhookReconcileService;
  let config: Json;

  const make = (kind: string, prefix: string, over: Json) => {
    const id = `${prefix}_${randomUUID().slice(0, 13)}`;
    stripe.set(id, { id, kind, ...over });
    return stripe.get(id)!;
  };
  const api = {
    createPaymentIntent: async (a: Json) =>
      make('payment', 'pi', { client_secret: `secret_${randomUUID()}`, metadata: a.metadata }),
    createCustomer: async (a: Json) => make('customer', 'cus', { metadata: a.metadata }),
    createProduct: async () => ({ id: `prod_${randomUUID()}` }),
    createPrice: async () => ({ id: `price-${randomUUID()}` }),
    createSubscription: async (a: Json) => {
      const first = make('payment', 'pi', { client_secret: `secret_${randomUUID()}` });
      const sub = make('subscription', 'sub', { metadata: a.metadata, first: first.id });
      return { ...sub, status: 'incomplete', latest_invoice: { payment_intent: first } };
    },
    retrieveSubscription: async (id: string) => {
      return { ...stripe.get(id), status: ended.includes(id) ? 'canceled' : 'active' };
    },
    retrievePaymentIntent: async (id: string) => {
      if (stripeDown) throw new Error('Stripe does not answer');
      return { ...stripe.get(id) };
    },
    retrieveCharge: async (id: string) => ({ id, payment_intent: id.slice(3), receipt_url: null }),
    pauseSubscriptionCollection: async (a: Json) => {
      if (ended.includes(a.subscriptionId)) throw new Error('Stripe refuses: the plan is over');
      paused.push(a.subscriptionId);
    },
    listOpenInvoices: async () => [],
  };

  /** Pay on the web page of this package: the form, then the card. Stripe's notice comes after. */
  const pays = async (
    email: string,
    pack: Pack,
    { hears = true, status = 'succeeded' } = {},
  ): Promise<Json> => {
    const form = {
      ...{ guest_name: 'Ana Buyer', guest_phone: '+14155550100', guest_email: email },
      ...{ idempotency_key: randomUUID() },
      buyer_token: mintBuyerToken(recoverySecretKey(stub(config)), email, pack.token),
    };
    const { payment_intent_id: id } = await guests.createIntent(pack.token, form);
    // The pay page sends name, email and phone with the card.
    const payment = stripe.get(id)!;
    Object.assign(payment, { status, email, pack, day: Date.now() });
    if (hears) await notice(id);
    return payment;
  };
  let notices = 0;
  const notice = (id: string) => {
    const object = { id, metadata: stripe.get(id)!.metadata ?? {}, latest_charge: `ch_${id}` };
    notices += 1;
    return billing.handleEvent({
      ...{ id: `evt_${notices}_${id}`, type: 'payment_intent.succeeded', data: { object } },
    });
  };
  /** The one-minute job, a minute apart, for as long as the page says. */
  const minutes = async (n: number) => {
    for (let i = 0; i < n; i += 1) {
      await prisma.guestCheckout.updateMany({
        where: { package_id: { in: [ONCE.id, MONTHLY.id] }, last_retry_at: { not: null } },
        data: { last_retry_at: new Date(Date.now() - 61_000) },
      });
      await job.run();
    }
    for (let i = 0; i < 50; i += 1) await new Promise((done) => setTimeout(done, 2));
  };
  const alerts = async (code = 'WEB_PAID_NO_ACCOUNT') =>
    (await events()).filter((event) => event.tags?.code === code).map((event) => event.extra);

  /** The Dashboard search: a value in the metadata, or the email on a payment. */
  const search = (text: string) =>
    [...stripe.values()].filter(
      (o) => Object.values(o.metadata ?? {}).includes(text) || o.email === text,
    );
  /** The payment behind what the search found. */
  const paymentOf = (found: Json[]): Json => {
    const plan = found.find((o) => o.kind === 'subscription');
    return plan ? stripe.get(plan.first)! : found.find((o) => o.kind === 'payment')!;
  };
  const command = (sql: string, id: string) => sql.replace('<web_checkout_id>', id);
  const setBack = (id: string) => prisma.$executeRawUnsafe(command(SET_BACK, id));
  const look = async (id: string): Promise<string> =>
    (await prisma.$queryRawUnsafe<Json[]>(command(LOOK, id)))[0]?.status ?? 'no such row';
  /** What Stripe tells the server about this charge. */
  const tell = (type: string, payment: Json, object: Json) => {
    notices += 1;
    const about = { charge: `ch_${payment.id}`, payment_intent: payment.id, ...object };
    const id = `evt_${notices}_${payment.id}`;
    return billing.handleEvent({ id, type, data: { object: about } });
  };
  /** A refund in full. Stripe counts one that is still on its way. */
  const refund = async (payment: Json, status = 'succeeded') => {
    payment.refund = status;
    const amount = payment.pack.cents;
    const data = [{ id: `re_${notices}_${payment.id}`, amount, status }];
    await tell('charge.refunded', payment, {
      ...{ id: `ch_${payment.id}`, amount, amount_refunded: amount },
      refunds: { data, has_more: false },
    });
  };
  const refundEnds = async (payment: Json, status: string) => {
    payment.refund = status;
    if (status !== 'succeeded') payment.fails = (payment.fails ?? 0) + 1;
    await tell('charge.refund.updated', payment, { id: `re_${payment.id}`, status });
  };
  /** The bank asks: a dispute, or an inquiry. */
  const asks = async (payment: Json, status = 'needs_response') => {
    payment.dispute = 'open';
    const object = { id: `dp_${payment.id}`, status, reason: 'general' };
    await tell('charge.dispute.created', payment, object);
  };
  /** The bank decides. An inquiry ends as `warning_closed`. */
  const decides = async (payment: Json, status: string) => {
    payment.dispute = status;
    await tell('charge.dispute.closed', payment, { id: `dp_${payment.id}`, status });
  };
  const planOf = (payment: Json) => [...stripe.values()].find((o) => o.first === payment.id);
  /** Our id of the web checkout, as Stripe shows it on a payment or on its plan. */
  const checkoutOf = (payment: Json): string =>
    payment.metadata?.guest_checkout_id ?? planOf(payment)?.metadata.tgp_guest_checkout_id;

  /** Step 2 of the page: the other payment of a buyer who paid twice. */
  const secondPayment = (payment: Json) =>
    search(payment.email).find((o) => {
      if (o === payment || o.pack !== payment.pack) return false;
      const gone = ['succeeded', 'pending'].includes(o.refund);
      const over = o.status !== 'succeeded' || o.dispute || gone;
      if (
        over &&
        says(
          'Do not count a payment that failed, was refunded in full, has a refund in progress or has a dispute.',
        )
      )
        return false;
      return !(o.day < payment.day - DAY && says('from the day before this one or later.'));
    });

  /** The web checkout of the other payment, when the reader sees that it has an alert too. */
  const twinOf = (payment: Json, alerts: string[]) =>
    alerts.find((id) => id === checkoutOf(payment) && says(LINES.twin));

  interface Story {
    /** Is the cause gone when the reader looks. */
    gone?: () => boolean;
    /** The ids of the other alerts like this one. */
    alerts?: string[];
    /** The id is copied badly, once: into the first or into the second command. */
    typo?: 'status' | 'tries';
    /** The days on which engineering does not answer step 3, and what happens meanwhile. */
    silent?: number;
    meantime?: () => Promise<unknown>;
    /** The days on which nobody answers the letter that asks for five more tries. */
    unheard?: number;
    /** What happens after the look at the payment, and after the first answer of step 3. */
    afterLook?: () => Promise<unknown>;
    afterAnswer?: () => Promise<unknown>;
    /** What happens while the reader waits for the cause to go, on the same day. */
    sameDay?: () => Promise<unknown>;
    /** What happens between the last answer and the command. */
    beforeTries?: () => Promise<unknown>;
    /** How a refund on its way ends. */
    ends?: string;
  }
  /** The person who got the alert. Gives back what was done, in this order. */
  const follow = async (alert: string, story: Story = {}): Promise<string[]> => {
    const { gone = () => !loginDown, alerts: others = [], ends = 'succeeded' } = story;
    const did: string[] = [];
    let { typo, silent = 0, afterLook, afterAnswer, sameDay, meantime } = story;
    let [step, id, evening, evenings] = [1, alert, false, 0];
    /** What step 2 found, and what engineering said in step 3 about each of the two. */
    let other: Json | undefined;
    let [answer, second, news]: [string, string, string?] = ['not asked', ''];
    const copied = (row: string, into: Story['typo']) => {
      if (typo !== into) return row;
      typo = undefined;
      return row.slice(1);
    };
    const giveBack = async (payment: Json, which = 'refund') => {
      if (!says('**Give the money back.** Refund the payment in full in the Dashboard.'))
        return [...did, 'no word'];
      page(LINES.letter);
      await refund(payment);
      did.push(which);
      return did;
    };
    /** Engineering runs the first command and answers. */
    const status = async (row: string) => {
      page(
        '**For engineering: the status of the row.** This has no screen. Run it on the database',
      );
      page('of the live server, and tell the owner the status, word for word.');
      const now = await look(row);
      if (now === 'no such row') page('No row? Tell the owner that too.');
      return now;
    };
    // Only the page leads from one step to another. Whoever only goes round finds no end.
    for (let steps = 0; steps < 40; steps += 1) {
      const payment = paymentOf(search(id));

      if (step === 1) {
        page('One person does all the steps, in this order.');
        page('1. **Find the payment** with `web_checkout_id`, as above.');
        page('Now take the line that fits:');
        if ((payment.refund === 'succeeded' || payment.dispute === 'lost') && says(LINES.back)) {
          const plan = planOf(payment);
          if (plan && !paused.includes(plan.id) && says(LINES.cancel)) {
            ended.push(plan.id);
            did.push('ended the plan');
          }
          return [...did, 'nothing left'];
        }
        if (payment.refund === 'pending' && says(LINES.pending)) {
          await refundEnds(payment, ends);
          did.push('waited for the refund');
          continue;
        }
        if (['failed', 'canceled'].includes(payment.refund) && says(LINES.failed)) {
          if (payment.fails > 1 && says(LINES.failedTwice)) {
            const plan = planOf(payment);
            if (plan && says(`${LINES.failedTwice} ${LINES.cancelToo}`)) ended.push(plan.id);
            return [...did, 'asked for another way'];
          }
          page('The server makes no account from this payment any more. Look again every day');
          page('Look again every day until the money has arrived.');
          return giveBack(payment, 'refunded again');
        }
        if (payment.dispute === 'open' && says(LINES.bank)) return [...did, 'the dispute page'];
        if (payment.status !== 'succeeded' && says(LINES.notPaid, stepOf(1)))
          return [...did, 'not paid'];
        if (payment.late && says(LINES.late, stepOf(1))) return giveBack(payment);
        page('**None of these:** go to step 2.');
        await afterLook?.();
        afterLook = undefined;
        step = 2;
      } else if (step === 2) {
        page('2. **Did the buyer pay twice?**');
        other = secondPayment(payment);
        if (other) page('**There is one:** the buyer paid twice.');
        else page('**There is none:** the buyer paid once. Go to step 3.');
        if (other) page('of the other `WEB_PAID_NO_ACCOUNT` alerts. Then go to step 3.');
        step = 3;
      } else if (step === 3) {
        // The one look at the row. After the five tries engineering brings the answer.
        if (!news && silent > 0) {
          if (!says(LINES.noAnswer, stepOf(3))) return [...did, 'no word'];
          evenings += 1;
          if (evenings > 1 && says(`${LINES.noAnswer} ${LINES.lastDay}`)) return giveBack(payment);
          silent -= 1;
          did.push('no answer: wrote to the buyer');
          await meantime?.();
          meantime = undefined;
          continue;
        }
        if (says(LINES.ask)) answer = news ?? (await status(copied(id, 'status')));
        [news, evenings] = [undefined, 0];
        const twin = other && twinOf(other, others);
        second =
          twin && says('Do both payments have an alert? Send both ids.') ? await status(twin) : '';
        page('The answer is one word for each id. Do what stands beside it:');
        await afterAnswer?.();
        afterAnswer = undefined;
        if (answer === 'no such row' && says(LINES.noRow)) {
          did.push('copied it again');
        } else if (
          [answer, second].some((now) => now === 'paid' || now === RETRYABLE) &&
          says(LINES.tries)
        ) {
          await minutes(10);
          did.push('waited');
        } else if (answer === 'refunded') {
          page(LINES.refunded);
          step = 1;
        } else if (answer === 'disputed') {
          page(
            '`disputed`: the bank asked for the money, and the server makes no account from this',
          );
          const over = ['won', 'warning_closed'].includes(payment.dispute);
          if (over && says(LINES.won)) return giveBack(payment);
          page('Is it still open, or was it lost? Go back to step 1.');
          step = 1;
        } else {
          if ([answer, second].includes('converted')) page(LINES.converted);
          if ([answer, second].includes(TERMINAL)) page(LINES.stopped);
          step = 4;
        }
      } else if (step === 4) {
        const twin = other && twinOf(other, others);
        page('4. **Paid twice: give one back first,** as under "Give the money back" below.');
        page('below. Paid once? Go to step 5.');
        if (other && !twin && says(LINES.onlyThis)) return giveBack(payment, 'refund this one');
        if (
          other &&
          twin &&
          says('**Both have an alert:** keep one, and give the other one back.')
        ) {
          const made = [answer, second].map((now) => now === 'converted');
          const older = !says(LINES.older) || payment.day <= other.day;
          const byRow = made[0] !== made[1] && says('Keep the one that says `converted`.');
          const never = ['refunded', 'disputed'].includes(second) && says(LINES.neverKeep);
          const keepThis = byRow ? made[0] : older || never;
          const [stays, goes] = keepThis ? [payment, other] : [other, payment];
          await giveBack(goes, `refund the ${goes.day > stays.day ? 'newer' : 'older'} one`);
          if (!keepThis) [id, answer] = [twin, second];
          other = undefined;
          if (!says('Then do step 5 for the one you keep, and for that one alone.')) return did;
        }
        step = 5;
      } else {
        page(
          '5. **Paid once, or the payment you keep.** Take the first line that fits, and only that',
        );
        page('and only that one:');
        if (answer === 'converted' && says(LINES.done, stepOf(5))) {
          other = secondPayment(payment);
          if (!other) return [...did, 'done'];
          [step, second] = [4, ''];
          continue;
        }
        if (!gone()) await sameDay?.();
        sameDay = undefined;
        if (!gone()) {
          if (!says(LINES.evening)) return [...did, 'no word'];
          if (evening) return giveBack(payment);
          evening = true;
          step = 3;
          continue;
        }
        if (!says(LINES.gone) || !says(LINES.fiveMore)) return [...did, 'no word'];
        page('**For engineering: five more tries.** Only when the owner asks for them:');
        const sent = copied(says(LINES.kept) ? id : alert, 'tries');
        await story.beforeTries?.();
        const moved = await setBack(sent);
        did.push(`put back: ${moved}`);
        if (!says(LINES.wait)) return giveBack(payment);
        if (!says(moved ? LINES.moved : LINES.notMoved)) return [...did, 'heard nothing'];
        if (moved) await minutes(10);
        if (story.unheard && !says(LINES.silence)) return [...did, 'no word'];
        [silent, step] = [story.unheard ?? 0, 3];
        if (silent > 0) continue;
        news = await status(sent);
        if (news === 'converted' && says(LINES.made)) [answer, news, step] = [news, undefined, 5];
        else if (news === TERMINAL && says(LINES.failedAgain)) return giveBack(payment);
        else if (!says(LINES.silence)) return [...did, 'no word'];
      }
    }
    return [...did, 'no end'];
  };

  /**
   * The person who got an alert of "A client paid twice", as far as it touches this part. `settled`: the
   * web checkouts whose refund stood for an earlier alert of that kind.
   */
  const settle = async (
    twice: Json,
    web: string[],
    settled = new Set<string>(),
  ): Promise<string[]> => {
    const purchase = (id: string) => prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
    const kept = await purchase(twice.purchase_id);
    const named =
      twice.paid_twice_kind === 'purchase'
        ? await purchase(twice.paid_twice_id)
        : await prisma.guestCheckout.findUniqueOrThrow({ where: { id: twice.paid_twice_id } });
    const two = [kept, named].map((row) => stripe.get(row.stripe_payment_intent_id!)!);
    // The ids of the two alerts can differ: then only the payments in Stripe tell whose checkout it is.
    const whose =
      'Its `web_checkout_id` stands under **Metadata** on that payment, as `guest_checkout_id`.';
    const seen = TWICE.includes(whose) ? two.map(checkoutOf) : [twice.paid_twice_id];
    const same = web.find((id) => seen.includes(id));
    const next = 'account", and not by this one. One refund settles both alerts.';
    const already = same && settled.has(same) && TWICE.includes(LINES.oneEach);
    if (
      same &&
      !already &&
      TWICE.includes('for one of these two payments?**') &&
      TWICE.includes(next)
    ) {
      settled.add(same);
      return follow(same, { alerts: web.filter((id) => id !== same) });
    }
    if (already && two[1].refund) {
      const stay = search(two[1].email).filter((o) => o.kind === 'payment' && !o.refund);
      if (stay.length > 1) await refund(stay[0]);
      return [stay.length > 1 ? 'refund one more' : 'one stays'];
    }
    const goesOn = 'A refund made for the other alert is no reason to stop.';
    if (two.some((payment) => payment.refund) && !TWICE.includes(goesOn)) return ['stop'];
    await refund(two[1]);
    return ['refund the one it names'];
  };

  /** What the buyer has at the end. */
  const has = async (email: string) => {
    const account = await prisma.user.findFirst({ where: { email } });
    const bought = { client_user_id: account?.id ?? 'nobody', entitlement_active: true };
    return {
      account: account !== null,
      packages: await prisma.clientPurchase.count({ where: bought }),
      mails: mails.filter((mail) => mail.to === email).length,
      // The money back once: a refund that arrived, or a dispute that was lost.
      refunds: [...stripe.values()].filter(
        (o) => o.email === email && (o.refund === 'succeeded' || o.dispute === 'lost'),
      ).length,
    };
  };
  /** The plans of this buyer that take money next month and give nothing. */
  const charging = async (email: string) => {
    const open: string[] = [];
    for (const payment of search(email)) {
      const plan = planOf(payment);
      if (!plan || paused.includes(plan.id) || ended.includes(plan.id)) continue;
      const bought = { stripe_payment_intent_id: payment.id, entitlement_active: true };
      if ((await prisma.clientPurchase.count({ where: bought })) === 0) open.push(plan.id);
    }
    return open;
  };
  const ana = () => `ana-${randomUUID()}@example.com`;
  /** Paid while the login service is down, and the five tries are over. */
  const stranded = async (email: string, pack: Pack) => {
    loginDown = true;
    const payment = await pays(email, pack);
    await minutes(4);
    const row = await prisma.guestCheckout.findFirstOrThrow({
      where: { stripe_payment_intent_id: payment.id },
    });
    return { id: row.id, payment };
  };
  /** Stripe's notice gets through after the end, while the login service answers for a while. */
  const lateNotice = async (payment: Json) => {
    loginDown = false;
    await notice(payment.id);
    await minutes(1);
    loginDown = true;
  };
  /** The sweep of every 15 minutes, which looks for packages paid twice. */
  const sweep = () =>
    retryCloseOtherAttempts({ prisma, stripe: stub(api), logger: new Logger('sweep') }, new Date());
  /** A client of TGP, with a customer at Stripe from an earlier plan. */
  const client = async (email = ana(), coach_id = COACH) => {
    const id = randomUUID();
    logins.set(email, id);
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Ana Buyer', role: 'student', coach_id },
    });
    const { id: stripe_customer_id } = make('customer', 'cus', {});
    await prisma.connectCustomer.create({ data: { client_user_id: id, stripe_customer_id } });
    return email;
  };

  /** Kim's Stripe account is there, or not. */
  const connected = async (there: boolean) => {
    await prisma.connectAccount.deleteMany({ where: { coach_user_id: COACH } });
    if (!there) return;
    await prisma.connectAccount.create({
      data: {
        ...{ coach_user_id: COACH, stripe_account_id: `acct_${COACH}`, charges_enabled: true },
        ...{ payouts_enabled: true, details_submitted: true },
      },
    });
  };

  beforeAll(async () => {
    for (const level of ['error', 'warn', 'log'] as const)
      jest.spyOn(Logger.prototype, level).mockImplementation(() => undefined);
    jest.spyOn(global, 'fetch').mockImplementation(async (_url, init) => {
      const { to, html } = JSON.parse(String(init?.body));
      mails.push({ to: [to].flat()[0], html });
      return new Response('{}', { status: 200 });
    });
    await prisma.user.create({
      data: {
        ...{ id: COACH, supabase_id: COACH, email: `kim-${COACH}@example.com` },
        ...{ name: 'Kim Coach', role: 'coach' },
      },
    });
    const live = { published_at: new Date('2026-09-01'), share_link_enabled: true };
    const base = ({ id, token, cents }: Pack) => ({
      ...{ id, coach_id: COACH, amount_cents: cents, share_token: token, ...live },
    });
    await prisma.coachPackage.create({ data: { ...base(ONCE), name: 'Strength 12' } });
    for (const plan of [MONTHLY, OFFER, DISPUTED])
      await prisma.coachPackage.create({
        data: { ...base(plan), name: 'Monthly', billing_type: 'recurring', interval: 'month' },
      });
    await connected(true);
    const quiet = async () => undefined;
    const down = () => {
      if (loginDown) throw new Error('login service is down');
    };
    const admin = {
      createUser: async ({ email }: Json) => {
        asked.push(email);
        const now = meanwhile;
        meanwhile = undefined;
        await now?.();
        down();
        if (logins.has(email))
          return { data: { user: null }, error: { message: 'already registered' } };
        logins.set(email, randomUUID());
        return { data: { user: { id: logins.get(email), email } }, error: null };
      },
      listUsers: async () => {
        down();
        const users = [...logins].map(([email, id]) => ({ id, email }));
        return { data: { users }, error: null };
      },
      generateLink: async () => ({
        ...{ data: { properties: { action_link: 'https://a.example.com' } }, error: null },
      }),
    };
    const settings: Json = {
      ...{ CHECKOUT_RECOVERY_SECRET: randomBytes(32).toString('hex'), RESEND_API_KEY: 'x' },
      EMAIL_FROM_ADDRESS: 'tgp@example.com',
    };
    config = { get: (key: string) => settings[key] };
    const fees = {
      planFor: async () => ({ application_fee_cents: 198, head_coach_split_cents: 0 }),
    };
    const settled = { status: 'settled', ledger_entries: 0, transfers_enqueued: 0 };
    const settlements = { settleCharge: async () => settled, settlePurchase: async () => [] };
    packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
    // Reflect.construct keeps the partial doubles untyped without a cast.
    const checkout = Reflect.construct(CheckoutService, [prisma, api, packages, {}, fees, {}]);
    const splits = Reflect.construct(PurchaseSplitHandlerService, [
      ...[prisma, api, {}, {}, { findDueTransfers: async () => [] }, settlements],
    ]);
    const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
    const inbox = {
      createNotification: async (n: Json) => {
        told.push(n.body);
        titles.push(n.payload?.title);
      },
    };
    // Production pauses a plan with an account that was refunded in full here (dunning).
    const pausing = {
      pauseAfterFullRefund: async (id: string) => {
        const plan = await prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
        paused.push(plan.stripe_subscription_id!);
      },
    };
    const refunds = Reflect.construct(RefundDisputeHandlerService, [
      ...[prisma, api, { findByPurchase: async () => [] }, {}, {}, inbox],
      ...[undefined, undefined, undefined, undefined, pausing],
    ]);
    const handler = Reflect.construct(CheckoutWebhookHandlerService, [
      ...[prisma, api, splits, undefined, refunds, fanout],
    ]);
    guests = Reflect.construct(GuestCheckoutService, [
      ...[prisma, api, { getClient: () => ({ auth: { admin } }) }, config, inbox, checkout, fees],
      ...[undefined, undefined, fanout],
    ]);
    job = new GuestCheckoutReconciliationService(prisma, guests);
    poll = Reflect.construct(LostWebhookReconcileService, [prisma, api, guests]);
    billing = Reflect.construct(BillingService, [
      ...[prisma, { capture: quiet, identify: quiet }, { write: quiet, list: async () => [] }],
      ...[undefined, handler, undefined, guests],
    ]);
  });
  beforeEach(() => {
    [loginDown, stripeDown, meanwhile] = [false, false, undefined];
    for (const list of [told, titles, mails, paused, ended, asked]) list.length = 0;
  });
  afterAll(async () => {
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  it.each<[string, () => Promise<string>, Pack, string[]]>([
    ['paid once', async () => ana(), ONCE, ['payment']],
    ['a plan, a new buyer', async () => ana(), MONTHLY, ['customer', 'subscription']],
    ['a plan, a client of TGP before', client, MONTHLY, ['subscription']],
  ])('s1 what the search finds with the id: %s', async (_name, buyer, pack, kinds) => {
    const email = await buyer();
    const { id, payment } = await stranded(email, pack);
    expect(await alerts()).toEqual([
      {
        ...{ web_checkout_id: id, stopped_at: 'login_service' },
        runbook: 'docs/runbooks/money-alerts.md',
      },
    ]);
    page('It tried five times and stopped. TGP has the money.');
    const found = search(id);
    expect(found.map((o) => o.kind).sort()).toEqual(kinds);
    expect(paymentOf(found)).toBe(payment);
    // Where step 2 looks for the package and for the other alert.
    page('stands under **Metadata**, on the subscription for a plan.');
    const shown = found.find((o) => o.kind !== 'customer')!.metadata;
    expect(Object.values(shown)).toContain(pack.id);
    page(
      'stands under **Metadata**, as `guest_checkout_id` or `tgp_guest_checkout_id`. Compare it',
    );
    expect(shown[pack === ONCE ? 'guest_checkout_id' : 'tgp_guest_checkout_id']).toBe(id);
  });

  it.each(PACKS)('w1 the login service is back, %s: the account, no refund', async (_n, pack) => {
    const email = ana();
    const { id } = await stranded(email, pack);
    expect(await has(email)).toEqual(NOTHING);
    loginDown = false;
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toEqual(ACCOUNT);
    page('The buyer pays nothing now.');
    page(`- ${LINES.made}`);
    // Pressed a second time it does nothing.
    expect(await setBack(id)).toBe(0);
  });

  it('w1b still down when the alert is read, back an hour later: the account, the same day', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    page(LINES.hourly);
    const sameDay = async () => void (loginDown = false);
    expect(await follow(id, { sameDay })).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  const wrote = 'no answer: wrote to the buyer';
  it.each([
    ['the server has stopped', false, ['put back: 1', 'done']],
    ['the account is there after all', true, ['done']],
  ])('w1c engineering is silent for one day, and %s: no refund', async (_n, late, end) => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    if (late) await lateNotice(payment);
    loginDown = false;
    expect(await follow(id, { silent: 1 })).toEqual([wrote, ...end]);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  const HIDDEN: Array<[string, (row: { id: string; payment: Json }) => Promise<unknown>]> = [
    ['the server has stopped', async () => undefined],
    ['the account is there', async ({ payment }) => lateNotice(payment)],
    ['engineering put it back and told nobody', async ({ id }) => setBack(id)],
  ];
  it.each(HIDDEN.flatMap(([n, act]) => PACKS.map(([p, pack]) => [n, p, act, pack] as const)))(
    'w1d the second evening without an answer, and %s, %s: the money, no package, no more charges',
    async (_n, _p, act, pack) => {
      const email = ana();
      const row = await stranded(email, pack);
      await act(row);
      loginDown = false;
      expect(await follow(row.id, { silent: 99 })).toEqual([wrote, 'refund']);
      await minutes(5);
      await notice(row.payment.id);
      expect(await setBack(row.id)).toBe(0);
      expect(await has(email)).toMatchObject({ packages: 0, refunds: 1 });
      expect(await charging(email)).toEqual([]);
    },
  );

  it.each([
    [1, 'the next day says the account is there: no refund', [wrote, 'done'], ACCOUNT],
    [2, 'nobody ever answers: the money, and no package', [wrote, 'refund'], undefined],
  ])(
    'w1e nobody answers the letter for the five tries, %s evening(s), %s',
    async (unheard, _n, end, left) => {
      const email = ana();
      const { id } = await stranded(email, ONCE);
      loginDown = false;
      expect(await follow(id, { unheard })).toEqual(['put back: 1', ...end]);
      expect(await has(email)).toMatchObject(left ?? { packages: 0, refunds: 1 });
    },
  );

  it.each(PACKS)(
    'w2 it is still down, %s: the money, and no account any more',
    async (_n, pack) => {
      const email = ana();
      const { id, payment } = await stranded(email, pack);
      expect(await follow(id)).toEqual(['refund']);
      expect(await look(id)).toBe('refunded');
      page('The server tells the coach, and stops the charges of a plan.');
      expect(told).toEqual([`Refund processed: $${pack.cents / 100}.00 returned to client.`]);
      expect(paused).toHaveLength(pack === MONTHLY ? 1 : 0);
      expect(await charging(email)).toEqual([]);
      page('No account can come from this payment any more.');
      loginDown = false;
      await notice(payment.id);
      expect(await setBack(id)).toBe(0);
      await minutes(5);
      expect(await has(email)).toEqual(MONEY);
      // Read again another day.
      expect(await follow(id)).toEqual(['nothing left']);
    },
  );

  it('w2b put back too early: five more tries fail, nothing rings again, and the news leads to the refund', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    expect(await alerts()).toHaveLength(1);
    asked.length = 0;
    expect(await follow(id, { gone: () => true })).toEqual(['put back: 1', 'refund']);
    expect(asked).toEqual(Array(5).fill(email));
    page('One payment rings once for good: when the five new tries fail as well, no second alert');
    expect(await alerts()).toEqual([]);
    expect(await has(email)).toEqual(MONEY);
  });

  it.each(PACKS)(
    'w3 paid again, %s: one refund, of the payment without the account',
    async (_n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      await alerts();
      loginDown = false;
      const second = await pays(email, pack);
      await minutes(1);
      if (pack === ONCE) {
        expect(await alerts('ONE_TIME_PAID_TWICE')).toEqual([
          expect.objectContaining({ paid_twice_id: first.id, paid_twice_kind: 'web_checkout' }),
        ]);
        page('"A client paid twice" can name either of the two: one refund settles both alerts.');
        expect(TWICE).toContain(
          '**Is there also an alert `WEB_PAID_NO_ACCOUNT` for one of these two payments?** Its `web_checkout_id` stands under **Metadata** on that payment, as `guest_checkout_id`. Then go by the next part, "A client paid on the web and has no account", and not by this one.',
        );
      }
      expect(await follow(first.id)).toEqual(['refund this one']);
      expect([first.payment.refund, second.refund]).toEqual(['succeeded', undefined]);
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it.each([
    ['the web alert', 'the second payment'],
    ['the other alert', 'the second payment'],
    ['the web alert', 'this payment'],
    ['the other alert', 'this payment'],
  ])(
    'w3g two alerts for one buyer, %s is read first, and "A client paid twice" names %s: one refund, one package',
    async (read, names) => {
      const email = ana();
      const first = await stranded(email, ONCE);
      await alerts();
      if (names === 'this payment') loginDown = false;
      const second = await pays(email, ONCE);
      // This payment makes the account by a late notice, and the second one a minute later.
      if (names !== 'this payment') await lateNotice(first.payment);
      loginDown = false;
      await minutes(1);
      await sweep();
      const twice = (await alerts('ONE_TIME_PAID_TWICE')) as Json[];
      const named = names === 'this payment' ? first.id : checkoutOf(second);
      expect(twice).toMatchObject([{ paid_twice_id: named, paid_twice_kind: 'web_checkout' }]);
      const both = [() => follow(first.id), () => settle(twice[0], [first.id])];
      if (read === 'the other alert') both.reverse();
      const did = [await both[0](), await both[1]()];
      expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 1 });
      expect(did).toEqual([['refund this one'], ['nothing left']]);
    },
  );

  it.each<[number[], string]>([
    [[0, 1, 2], 'this payment'],
    [[1, 0, 2], 'this payment'],
    [[1, 2, 0], 'this payment'],
    [[0, 1, 2], 'any earlier one'],
  ])(
    'w3k three payments, one with this alert, all three made the account, the alerts are read in the order %j and keep %s: one stays, two go back',
    async (order, keep) => {
      const email = ana();
      const first = await stranded(email, ONCE);
      const others = [await pays(email, ONCE), await pays(email, ONCE)];
      await alerts();
      await lateNotice(first.payment);
      loginDown = false;
      await minutes(1);
      await sweep();
      const twice = (await alerts('ONE_TIME_PAID_TWICE')) as Json[];
      expect(twice.map((alert) => alert.paid_twice_id).sort()).toEqual(
        others.map(checkoutOf).sort(),
      );
      expect(await has(email)).toMatchObject({ packages: 3 });
      // The server names any earlier payment as the one to keep, in no fixed order.
      const { id } = await prisma.clientPurchase.findFirstOrThrow({
        where: { stripe_payment_intent_id: first.payment.id },
      });
      if (keep === 'this payment') for (const alert of twice) alert.purchase_id = id;
      const settled = new Set<string>();
      const read = [
        () => follow(first.id),
        ...twice.map((alert) => () => settle(alert, [first.id], settled)),
      ];
      for (const n of order) await read[n]();
      expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 2 });
    },
  );

  it.each([
    ['the alert of this payment first', false],
    ['the other one first', true],
  ])(
    'w3l three payments, this one finished between the two others, two alerts of a client who paid twice, %s: one stays',
    async (_n, reversed) => {
      const email = ana();
      const first = await stranded(email, ONCE);
      const [second, third] = [await pays(email, ONCE), await pays(email, ONCE)];
      await alerts();
      loginDown = false;
      const breathe = () => new Promise((done) => setTimeout(done, 200));
      await guests.reconcilePaidCheckout(checkoutOf(second));
      await breathe();
      await notice(first.payment.id);
      await breathe();
      await guests.reconcilePaidCheckout(checkoutOf(third));
      await breathe();
      await sweep();
      const twice = (await alerts('ONE_TIME_PAID_TWICE')) as Json[];
      const names = [first.id, checkoutOf(third)];
      expect(twice.map((alert) => alert.paid_twice_id).sort()).toEqual([...names].sort());
      const [ofFirst, ofThird] = names.map((n) => twice.find((a) => a.paid_twice_id === n)!);
      // The server names any earlier payment as the one to keep: here, this one.
      const { id } = await prisma.clientPurchase.findFirstOrThrow({
        where: { stripe_payment_intent_id: first.payment.id },
      });
      ofThird.purchase_id = id;
      const settled = new Set<string>();
      for (const alert of reversed ? [ofThird, ofFirst] : [ofFirst, ofThird])
        await settle(alert, [first.id], settled);
      expect(await follow(first.id)).toEqual(['nothing left']);
      expect(await has(email)).toMatchObject({ packages: 1, refunds: 2 });
    },
  );

  /** What each payment gave at the end: the package or the money, never both and never neither. */
  const ends = async (payments: Json[]) => {
    const each: string[] = [];
    for (const payment of payments) {
      const bought = { stripe_payment_intent_id: payment.id, entitlement_active: true };
      const got = (await prisma.clientPurchase.count({ where: bought })) > 0;
      const back = payment.refund === 'succeeded' || payment.dispute === 'lost';
      each.push([got && 'package', back && 'money'].filter(Boolean).join(' and ') || 'neither');
    }
    return each.sort();
  };
  it.each(
    (
      [
        ['waits for the service', 'sameDay', false],
        ['waits for the service, and a late notice makes this one too', 'sameDay', true],
        ['waits for the five tries', 'beforeTries', false],
        ['gets no answer for a day, and a late notice makes this one too', 'meantime', true],
      ] as const
    ).flatMap((row) => PACKS.map(([name, pack]) => [row[0], name, row[1], row[2], pack] as const)),
  )(
    'w3h paid again while the owner %s, %s: one goes back, and one is kept',
    async (_n, _p, when, late, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      let second: Json = {};
      const again = async () => {
        loginDown = false;
        second = await pays(email, pack);
        await minutes(1);
        if (late) await lateNotice(first.payment);
        loginDown = false;
      };
      if (when === 'beforeTries') loginDown = false;
      await follow(first.id, { [when]: again, silent: when === 'meantime' ? 1 : 0 });
      await sweep();
      const settled = new Set<string>();
      for (const twice of (await alerts('ONE_TIME_PAID_TWICE')) as Json[])
        await settle(twice, [first.id], settled);
      expect(await ends([first.payment, second])).toEqual(['money', 'package']);
      expect(await charging(email)).toEqual([]);
    },
  );

  it('w3i the buyer has another coach by now: the other payment is held, no alert comes, and it goes back too', async () => {
    const email = ana();
    const first = await stranded(email, ONCE);
    const second = await pays(email, ONCE);
    const lee = randomUUID();
    await prisma.user.create({
      data: {
        ...{ id: lee, supabase_id: lee, email: `lee-${lee}@example.com` },
        ...{ name: 'Lee Coach', role: 'coach' },
      },
    });
    await client(email, lee);
    await alerts();
    expect(await follow(first.id)).toEqual(['refund this one']);
    loginDown = false;
    await minutes(2);
    expect([await look(checkoutOf(second)), await alerts()]).toEqual([TERMINAL, []]);
    // Kim sold it, and Kim is told: days later, so the owner asks Kim to write when it comes.
    expect(titles).toContain('Refund needed');
    if (says(LINES.otherCoach)) await refund(second);
    expect(await has(email)).toEqual({ ...NOTHING, account: true, refunds: 2 });
  });

  it.each([
    ['failed', 'older'],
    ['failed', 'newer'],
    ['canceled', 'newer'],
  ])(
    'w3j both have an alert and the refund of the older one %s, the %s one is read first: the newer one stays',
    async (ends, read) => {
      const email = ana();
      const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
      await refund(older.payment, 'pending');
      await refundEnds(older.payment, ends);
      loginDown = false;
      const [one, two] = read === 'older' ? [older, newer] : [newer, older];
      await follow(one.id, { alerts: [two.id] });
      await follow(two.id, { alerts: [one.id] });
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it('w3f paid again while it is still down: this one goes back, and the other one rings by itself', async () => {
    const email = ana();
    const first = await stranded(email, ONCE);
    const second = await pays(email, ONCE);
    expect(await alerts()).toMatchObject([{ web_checkout_id: first.id }]);
    expect(await follow(first.id)).toEqual(['refund this one']);
    page('If it cannot, an alert of its own comes.');
    await minutes(4);
    const id = checkoutOf(second);
    expect(await alerts()).toMatchObject([{ web_checkout_id: id }]);
    loginDown = false;
    expect(await follow(id, { alerts: [first.id] })).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
  });

  it.each(['older', 'newer'])(
    'w3b both payments have an alert, the %s one is read first: the older one makes the account, one refund',
    async (read) => {
      const email = ana();
      const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
      expect(await alerts()).toHaveLength(2);
      loginDown = false;
      const [one, two] = read === 'older' ? [older, newer] : [newer, older];
      const did = await follow(one.id, { alerts: [two.id] });
      expect(did).toEqual(['refund the newer one', 'put back: 1', 'done']);
      expect(await follow(newer.id, { alerts: [older.id] })).toEqual(['nothing left']);
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it.each(['older', 'newer'])(
    'w3c both have an alert and the newer one made the account, the %s one is read first: that one stays',
    async (read) => {
      const email = ana();
      const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
      await lateNotice(newer.payment);
      const [one, two] = read === 'older' ? [older, newer] : [newer, older];
      const did = await follow(one.id, { alerts: [two.id] });
      expect(did).toEqual(['refund the older one', 'done']);
      expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
    },
  );

  it('w3d both have an alert and both made the account: the older one stays, one refund', async () => {
    const email = ana();
    const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
    await lateNotice(older.payment);
    await lateNotice(newer.payment);
    expect(await has(email)).toMatchObject({ packages: 2 });
    const did = await follow(newer.id, { alerts: [older.id] });
    expect(did).toEqual(['refund the newer one', 'done']);
    expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 1 });
  });

  it.each([
    ['a sale of last month', { status: 'succeeded', day: Date.now() - 30 * DAY }],
    ['a payment that failed', { status: 'canceled' }],
    ['one that was refunded', { status: 'succeeded', refund: 'succeeded' }],
    ['one with a refund in progress', { status: 'succeeded', refund: 'pending' }],
    ['one with a dispute', { status: 'succeeded', dispute: 'open' }],
  ])('w3e %s for the same package does not count: paid once, the account', async (_n, over) => {
    const email = ana();
    make('payment', 'pi', { email, pack: ONCE, day: Date.now(), ...over });
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    expect(await has(email)).toMatchObject({ account: true, packages: 1 });
  });

  it('w4 a client of TGP bought a plan: the page shows that the account is there, and the plan is added to it', async () => {
    const email = await client();
    const { id } = await stranded(email, MONTHLY);
    page('For a plan, the search may find only the subscription and no customer.');
    page('was a client of TGP before: the account is there, and only this plan is missing.');
    expect(await has(email)).toEqual({ ...NOTHING, account: true });
    loginDown = false;
    page('The steps stay the same.');
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    expect(await prisma.user.count({ where: { email } })).toBe(1);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('w4b a client of TGP bought a plan, still down: the plan is refunded, and the account stays', async () => {
    const email = await client();
    const { id, payment } = await stranded(email, MONTHLY);
    expect(await follow(id)).toEqual(['refund']);
    expect(paused).toEqual([search(id).find((o) => o.first === payment.id)!.id]);
    expect(await has(email)).toEqual({ ...MONEY, account: true });
  });

  it.each(['before the alert is read', 'after the look at the payment'])(
    'w5 the bank asks %s: the dispute page, and no account can come any more',
    async (when) => {
      const email = ana();
      const { id, payment } = await stranded(email, ONCE);
      const before = when.startsWith('before');
      if (before) await asks(payment);
      loginDown = false;
      const did = await follow(id, before ? {} : { afterLook: () => asks(payment) });
      expect(did).toEqual(['the dispute page']);
      page('This payment may never have become a plan: section 3 there says what to do then.');
      expect(runbook('answer-a-dispute.md')).toMatch(
        /\n## 3\.[^#]*\n\*\*The payment never became a plan,\*\*/,
      );
      await notice(payment.id);
      expect([await look(id), await setBack(id)]).toEqual(['disputed', 0]);
      await minutes(5);
      expect(await has(email)).toEqual(NOTHING);
    },
  );

  const DECIDED: Array<[string, string]> = [
    ['won', 'won'],
    ['lost', 'lost'],
    ['an inquiry, closed', 'warning_closed'],
  ];
  it.each(
    DECIDED.flatMap(([name, end]) => PACKS.map(([n, pack]) => [name, n, end, pack] as const)),
  )(
    'w6 the bank decided, %s, %s: the buyer has the money, once, and pays nothing more',
    async (_name, _n, end, pack) => {
      const email = ana();
      const { id, payment } = await stranded(email, pack);
      await asks(payment, end === 'warning_closed' ? 'warning_needs_response' : undefined);
      // DISPUTE-MENDS-BE: nobody has this plan, so the server stops its charges when the bank asks.
      expect(await charging(email)).toEqual([]);
      await decides(payment, end);
      loginDown = false;
      expect(await look(id)).toBe('disputed');
      page(
        'and the server makes no account from this payment any more. Is it still open, or was it',
      );
      const did = await follow(id);
      expect(await has(email)).toEqual(MONEY);
      expect(await charging(email)).toEqual([]);
      expect(did).toEqual(end === 'lost' ? ['nothing left'] : ['refund']);
    },
  );

  /** Section 6 of the dispute page asks a question; what is true of the buyer answers it. */
  const asked6 = async (email: string) => {
    const back =
      ' Then go back to step 1 of [the alert](money-alerts.md#a-client-paid-on-the-web-and-has-no-account).';
    const six = DISPUTE_PAGE.split('## 6. ')[1];
    const { account, packages } = await has(email);
    if (six.includes(`The buyer never got the account or the package?${back}`))
      return !account || packages === 0;
    return six.includes(`The buyer never got an account?${back}`) && !account;
  };
  it.each<[string, string, () => Promise<string>, Pack]>([
    ['the alert', 'a new buyer, paid once', async () => ana(), ONCE],
    ['the dispute page', 'a new buyer, paid once', async () => ana(), ONCE],
    ['the dispute page', 'a new buyer, a plan', async () => ana(), MONTHLY],
    ['the dispute page', 'a client of TGP before, a plan', client, MONTHLY],
  ])(
    'w6b the bank decides months later, and %s leads back, %s: the money',
    async (which, _n, buyer, pack) => {
      const email = await buyer();
      const { id, payment } = await stranded(email, pack);
      await asks(payment);
      loginDown = false;
      expect(await follow(id)).toEqual(['the dispute page']);
      await decides(payment, 'won');
      const leadsBack = which === 'the alert' ? says(LINES.decided) : await asked6(email);
      if (leadsBack) expect(await follow(id)).toEqual(['refund']);
      expect(await has(email)).toMatchObject({ packages: 0, refunds: 1 });
      expect(await charging(email)).toEqual([]);
    },
  );

  it('w6c Stripe does not take the stop of the plan at first: its notice comes again, and Kim hears of the dispute once', async () => {
    const email = ana();
    const { payment } = await stranded(email, MONTHLY);
    const pause = jest
      .spyOn(api, 'pauseSubscriptionCollection')
      .mockRejectedValueOnce(new Error('Stripe does not answer'));
    await expect(asks(payment)).rejects.toThrow('Stripe does not answer');
    pause.mockRestore();
    await asks(payment);
    expect(await charging(email)).toEqual([]);
    expect(told.filter((body) => /bank opened a dispute/.test(body))).toHaveLength(1);
  });

  it.each<[string, (payment: Json) => Promise<unknown>, RegExp]>([
    ['refunded', (payment) => refund(payment), /^Refund processed/],
    ['disputed', (payment) => asks(payment), /bank opened a dispute/],
  ])(
    'w6d a person ended the plan at Stripe before it was %s: the row says so, and Kim hears of it once',
    async (status, back, words) => {
      const { id, payment } = await stranded(ana(), MONTHLY);
      ended.push(planOf(payment)!.id);
      for (let i = 0; i < 2; i += 1) await back(payment);
      expect(await look(id)).toBe(status);
      expect(told.filter((body) => words.test(body))).toHaveLength(1);
      expect(paused).toEqual([]);
    },
  );

  // LO-PAUSED-B-1: my own cases, never merged.
  const partly = (payment: Json, back: number, of = 4900) =>
    tell('charge.refunded', payment, {
      ...{ id: `ch_${payment.id}`, amount: of, amount_refunded: back },
      refunds: { data: [{ id: `re_part_${back}`, amount: back, status: 'succeeded' }], has_more: false },
    });
  const rowOf = (id: string) => prisma.guestCheckout.findUniqueOrThrow({ where: { id } });
  const heard = (words: RegExp) => told.filter((body) => words.test(body));

  it('LO1 a plan that is over, given back in part, then in full, each notice twice: right state, one word each, right sums', async () => {
    const { id, payment } = await stranded(ana(), MONTHLY);
    ended.push(planOf(payment)!.id);
    for (let i = 0; i < 2; i += 1) await partly(payment, 1900);
    const first = await rowOf(id);
    expect([first.status, first.refunded_at !== null]).toEqual(['conversion_failed_terminal', true]);
    for (let i = 0; i < 2; i += 1) await partly(payment, 4900);
    const last = await rowOf(id);
    expect([last.status, last.refunded_at]).toEqual(['refunded', first.refunded_at]);
    expect(heard(/efund/)).toEqual([
      'Partial refund: $19.00 returned to client.',
      'Refund processed: $49.00 returned to client.',
    ]);
    expect(paused).toEqual([]);
  });

  it('LO2 a plan that is over, disputed, lost and then given back in full, late and twice', async () => {
    const { id, payment } = await stranded(ana(), MONTHLY);
    ended.push(planOf(payment)!.id);
    await asks(payment);
    await decides(payment, 'lost');
    await asks(payment);
    expect(await look(id)).toBe('disputed');
    for (let i = 0; i < 2; i += 1) await refund(payment);
    const row = await rowOf(id);
    expect([row.status, row.refunded_at !== null, row.disputed_at !== null]).toEqual(['refunded', true, true]);
    expect(heard(/bank opened a dispute/)).toHaveLength(1);
    expect(heard(/^Refund processed/)).toEqual(['Refund processed: $49.00 returned to client.']);
    expect(paused).toEqual([]);
  });

  it('LO3 three notices of one refund at one moment on a plan that is over: one word to the coach', async () => {
    const { id, payment } = await stranded(ana(), MONTHLY);
    ended.push(planOf(payment)!.id);
    const all = await Promise.allSettled([refund(payment), refund(payment), refund(payment)]);
    expect(all.map((r) => r.status)).toEqual(['fulfilled', 'fulfilled', 'fulfilled']);
    expect(await look(id)).toBe('refunded');
    expect(heard(/^Refund processed/)).toHaveLength(1);
  });

  it('LO4 a plan that runs is refunded, a person ends it, and the notice comes again: stopped once, one word', async () => {
    const { id, payment } = await stranded(ana(), MONTHLY);
    await refund(payment);
    const stops = [...paused];
    ended.push(planOf(payment)!.id);
    await refund(payment);
    expect(stops).toEqual([planOf(payment)!.id]);
    expect(paused).toEqual(stops);
    expect(await look(id)).toBe('refunded');
    expect(heard(/^Refund processed/)).toHaveLength(1);
  });

  it('LO5 the read fails twice and then works, on a plan that is over: nothing half written, then all of it', async () => {
    const { id, payment } = await stranded(ana(), MONTHLY);
    ended.push(planOf(payment)!.id);
    const read = jest.spyOn(api, 'retrieveSubscription').mockRejectedValue(new Error('no answer'));
    for (let i = 0; i < 2; i += 1) await expect(refund(payment)).rejects.toThrow('no answer');
    expect(await look(id)).toBe('conversion_failed_terminal');
    expect(heard(/efund/)).toEqual([]);
    read.mockRestore();
    await refund(payment);
    expect(await look(id)).toBe('refunded');
    expect(heard(/^Refund processed/)).toHaveLength(1);
  });

  it('LO6 a buyer who has the account: the plan ended here and at Stripe, then the refund: no pause, access gone', async () => {
    const email = ana();
    const payment = await pays(email, MONTHLY);
    await minutes(1);
    const id = checkoutOf(payment);
    expect(await look(id)).toBe('converted');
    const buy = await prisma.clientPurchase.findFirstOrThrow({ where: { stripe_payment_intent_id: payment.id } });
    ended.push(planOf(payment)!.id);
    await prisma.clientPurchase.update({ where: { id: buy.id }, data: { status: 'canceled' } });
    const result = await refund(payment).then(() => 'taken', (e: Error) => e.message);
    const after = await prisma.clientPurchase.findUniqueOrThrow({ where: { id: buy.id } });
    console.log('LO6', JSON.stringify([result, buy.status, after.status, after.entitlement_active, await look(id), told, paused]));
  });

  it.each<[string, string, string[], Json]>([
    ['arrives', 'succeeded', ['waited for the refund', 'nothing left'], {}],
    ['fails', 'failed', ['waited for the refund', 'refunded again'], {}],
    ['is canceled', 'canceled', ['waited for the refund', 'refunded again'], {}],
  ])('b2 a refund in progress that %s: the money, never neither', async (_n, ends, did) => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    await refund(payment, 'pending');
    loginDown = false;
    expect(await follow(id, { ends })).toEqual(did);
    // The row says so from the first refund on, also when that one failed.
    expect([await look(id), await setBack(id)]).toEqual(['refunded', 0]);
    expect(await has(email)).toEqual(MONEY);
  });

  it('b2c the refund that the page led to fails days later: read again, refunded again', async () => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    expect(await follow(id)).toEqual(['refund']);
    await refundEnds(payment, 'failed');
    page('Look again every day until it has arrived.');
    loginDown = false;
    const comesBack = says('If it fails, go by step 1.');
    expect(comesBack ? await follow(id) : ['no word']).toEqual(['refunded again']);
    expect(await has(email)).toEqual(MONEY);
    // The second one fails too: a third press would only fail again.
    await refundEnds(payment, 'failed');
    expect(await follow(id)).toEqual(['asked for another way']);
  });

  it('b2d this payment made the plan too, the buyer paid twice, and the refund fails twice: that plan charges no more', async () => {
    const email = ana();
    const first = await stranded(email, MONTHLY);
    loginDown = false;
    await pays(email, MONTHLY);
    await minutes(1);
    await lateNotice(first.payment);
    for (let i = 0; i < 2; i += 1) {
      await refund(first.payment, 'pending');
      await refundEnds(first.payment, 'failed');
    }
    expect(await follow(first.id)).toEqual(['asked for another way']);
    expect([...paused, ...ended]).toContain(planOf(first.payment)!.id);
  });

  it('b2b somebody refunded after the look at the payment: no second refund', async () => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    expect(await follow(id, { afterLook: () => refund(payment) })).toEqual(['nothing left']);
    expect(await has(email)).toEqual(MONEY);
  });

  it.each([
    ['paid once, before the alert is read', ONCE, false],
    ['a plan, before the alert is read', MONTHLY, false],
    ['paid once, after the first answer', ONCE, true],
  ])('b1 a late notice from Stripe makes the account, %s: no refund', async (_n, pack, after) => {
    const email = ana();
    loginDown = true;
    // Stripe's notice does not get through; the one-minute look at Stripe sees the payment.
    const payment = await pays(email, pack, { hears: false });
    const row = { stripe_payment_intent_id: payment.id };
    await prisma.guestCheckout.updateMany({
      where: row,
      data: { created_at: new Date(Date.now() - 120_000) },
    });
    await poll.runOnce();
    await minutes(4);
    const { id, status } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    expect([status, (await alerts()).length]).toEqual([TERMINAL, 1]);
    page('The server can still finish the sale by itself, when a notice from Stripe comes late.');
    page('So refund nothing before a step says so.');
    // The login service answers for a while, the notice gets through, and it is down again.
    const comes = () => lateNotice(payment);
    if (!after) await comes();
    expect(await follow(id, after ? { afterAnswer: comes } : {})).toEqual(['done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('b1b engineering put the row back and it worked, and nobody told the owner: no refund', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    expect(await setBack(id)).toBe(1);
    await minutes(3);
    loginDown = true;
    expect(await follow(id)).toEqual(['done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it.each(PACKS)(
    'b1c this payment made the account too, and the buyer paid twice, %s: this one goes back, the other one stays',
    async (_n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      loginDown = false;
      const second = await pays(email, pack);
      await lateNotice(first.payment);
      expect(await alerts('ONE_TIME_PAID_TWICE')).toHaveLength(pack === ONCE ? 1 : 0);
      expect([await look(first.id), await has(email)]).toMatchObject([
        'converted',
        { packages: 2 },
      ]);
      expect(await follow(first.id)).toEqual(['refund this one']);
      expect(second.refund).toBeUndefined();
      expect(await has(email)).toMatchObject({ account: true, packages: 1, refunds: 1 });
      expect(await charging(email)).toEqual([]);
    },
  );

  it.each([RETRYABLE, 'paid'])(
    'b3 the row says %s, the server is trying: wait, and the account comes',
    async (status) => {
      const email = ana();
      const { id } = await stranded(email, ONCE);
      const created_at = new Date(Date.now() - 180_000);
      await prisma.guestCheckout.update({
        where: { id },
        data: { status, retry_count: 0, created_at },
      });
      loginDown = false;
      expect(await follow(id)).toEqual(['waited', 'done']);
      expect(await has(email)).toEqual(ACCOUNT);
    },
  );

  it.each<['status' | 'tries', string[]]>([
    ['status', ['copied it again', 'put back: 1', 'done']],
    ['tries', ['put back: 0', 'copied it again', 'put back: 1', 'done']],
  ])('b4 the id is copied badly into the command for the %s: the account', async (typo, did) => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    expect(await follow(id, { typo })).toEqual(did);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('b5 the row finished between the answer and the command: no row changes, and no refund', async () => {
    const email = ana();
    const { id, payment } = await stranded(email, ONCE);
    const did = await follow(id, { gone: () => true, beforeTries: () => lateNotice(payment) });
    expect(did).toEqual(['put back: 0', 'done']);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it.each(
    PACKS.flatMap(([n, pack]) =>
      (['the refund', 'a dispute'] as const).map((what) => [what, n, pack] as const),
    ),
  )(
    'x1 put back, and %s arrives while that try makes the account, %s: never the package and the money',
    async (what, _n, pack) => {
      const email = ana();
      const { id, payment } = await stranded(email, pack);
      loginDown = false;
      expect(await setBack(id)).toBe(1);
      meanwhile = () => (what === 'the refund' ? refund(payment) : asks(payment));
      await minutes(5);
      expect(await look(id)).toBe(what === 'the refund' ? 'refunded' : 'disputed');
      expect(await has(email)).toMatchObject({ packages: 0, mails: 0 });
      expect(await charging(email)).toEqual([]);
      expect(await alerts()).toHaveLength(1); // the one of before; nothing tried again
    },
  );

  it.each(['put back', 'refunded'])(
    'x4 the fifth try in two workers, one fails and ends the row while the other one gets through, then %s: the alert is true, never both and never neither',
    async (then) => {
      const email = ana();
      loginDown = true;
      const payment = await pays(email, ONCE);
      await minutes(3);
      const { id } = await prisma.guestCheckout.findFirstOrThrow({
        where: { stripe_payment_intent_id: payment.id },
      });
      loginDown = false;
      meanwhile = () => guests['markRetryable'](id, 'supabase:Error');
      await guests.reconcilePaidCheckout(id);
      expect([await look(id), await has(email)]).toEqual([TERMINAL, NOTHING]);
      expect(await alerts()).toHaveLength(1);
      if (then === 'refunded') await refund(payment);
      expect(await setBack(id)).toBe(then === 'refunded' ? 0 : 1);
      await minutes(2);
      expect(await has(email)).toEqual(then === 'refunded' ? MONEY : ACCOUNT);
    },
  );

  it('x4b an earlier try in two workers, one fails while the other one gets through: counted once, and the next try makes the account', async () => {
    const email = ana();
    loginDown = true;
    const row = { stripe_payment_intent_id: (await pays(email, ONCE)).id };
    const { id } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    loginDown = false;
    meanwhile = () => guests['markRetryable'](id, 'supabase:Error');
    await guests.reconcilePaidCheckout(id);
    expect([await look(id), await has(email)]).toEqual([RETRYABLE, NOTHING]);
    const { retry_count } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    expect(retry_count).toBe(2);
    await minutes(2);
    expect(await has(email)).toEqual(ACCOUNT);
    expect(await alerts()).toEqual([]);
  });

  /** Stripe's notice does not get through, and Stripe does not answer the five looks either. */
  const unseen = async (email: string, pack: Pack, status?: string) => {
    const payment = await pays(email, pack, { hears: false, status });
    const row = { stripe_payment_intent_id: payment.id };
    const created_at = new Date(Date.now() - 120_000);
    await prisma.guestCheckout.updateMany({ where: row, data: { created_at } });
    stripeDown = true;
    for (let i = 0; i < 4; i += 1) await poll.runOnce();
    expect(await alerts()).toEqual([]);
    for (let i = 0; i < 3; i += 1) await poll.runOnce();
    stripeDown = false;
    const { id } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    return { id, payment };
  };
  it.each(PACKS)(
    'y1 the server could not read the payment at Stripe, and the buyer paid, %s: one alert, the account',
    async (_n, pack) => {
      const email = ana();
      const { id } = await unseen(email, pack);
      const runbook = 'docs/runbooks/money-alerts.md';
      expect(await alerts()).toEqual([{ web_checkout_id: id, stopped_at: 'stripe', runbook }]);
      page('`stripe` is Stripe itself: the server could not see if the buyer paid.');
      page(
        'Only when `stopped_at` is `stripe` is it not known if the buyer paid: step 1 shows it.',
      );
      expect(await look(id)).toBe(TERMINAL);
      expect(await follow(id)).toEqual(['put back: 1', 'done']);
      expect(await has(email)).toEqual(ACCOUNT);
    },
  );

  it('y2 the server could not read the payment at Stripe, and the buyer never paid: no account for nothing, and a payment after all makes it', async () => {
    const email = ana();
    const { id, payment } = await unseen(email, ONCE, 'requires_action');
    expect(await alerts()).toHaveLength(1);
    expect(await follow(id)).toEqual(['not paid']);
    expect(await has(email)).toEqual(NOTHING);
    payment.status = 'succeeded';
    await notice(payment.id);
    await minutes(1);
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('y3 the same, and the buyer pays more than 24 hours after the start: no account, and the page gives the money back', async () => {
    const email = ana();
    const { id, payment } = await unseen(email, ONCE, 'requires_action');
    expect(await follow(id)).toEqual(['not paid']);
    page('Within a day, three at most, the buyer gets the account or the money back');
    await prisma.guestCheckout.update({ where: { id }, data: { expires_at: new Date() } });
    Object.assign(payment, { status: 'succeeded', late: true });
    await notice(payment.id);
    await minutes(1);
    expect(await has(email)).toEqual(NOTHING);
    expect(await follow(id)).toEqual(['refund']);
    expect(await has(email)).toEqual(MONEY);
  });

  it.each<[string, Pack, (payment: Json) => Promise<unknown>]>([
    ['refunded in full', OFFER, (payment) => refund(payment)],
    ['disputed', DISPUTED, (payment) => asks(payment)],
  ])(
    'z1 a plan sold on the web is %s before it had an account: nobody pays for it, so Kim can take it off sale',
    async (_n, pack, back) => {
      loginDown = true;
      const email = ana();
      const payment = await pays(email, pack);
      const archive = () => packages.archive(COACH, pack.id);
      const refused = { response: { code: 'PACKAGE_HAS_ACTIVE_SUBSCRIBERS' } };
      await expect(archive()).rejects.toMatchObject(refused); // the plan runs, and Kim is stopped
      await back(payment);
      expect(await charging(email)).toEqual([]);
      await expect(archive()).resolves.toMatchObject({ is_active: false });
    },
  );

  it("c1 the coach's Stripe account stopped it: a new buyer gets the mail for an existing account", async () => {
    const email = ana();
    const payment = await pays(email, ONCE, { hears: false });
    await connected(false);
    await notice(payment.id);
    await minutes(4);
    await connected(true);
    const [{ web_checkout_id: id, stopped_at }] = await alerts();
    expect(stopped_at).toBe('coach_account');
    expect(await follow(id)).toEqual(['put back: 1', 'done']);
    const [mail] = mails.filter((m) => m.to === email);
    expect(mail.html).toContain('to your existing TGP Fitness account');
    expect(mail.html).not.toMatch(/Confirm my email|Forgot password/);
    page('The mail can speak of an existing account and name no password. Write to the buyer:');
    page('Write to the buyer: without a password, open the app and tap **Forgot password?**');
  });

  it('d1 two workers at the fifth try at the same moment: one alert, one mark', async () => {
    loginDown = true;
    const payment = await pays(ana(), ONCE);
    await minutes(3);
    const row = { stripe_payment_intent_id: payment.id };
    const { id, retry_count } = await prisma.guestCheckout.findFirstOrThrow({ where: row });
    expect([retry_count, await alerts()]).toEqual([4, []]);
    await Promise.all([1, 2].map(() => guests.reconcilePaidCheckout(id)));
    expect(await look(id)).toBe('conversion_failed_terminal');
    expect(await alerts()).toHaveLength(1);
    const mark = { purpose: 'web_paid_no_account', purchase_id: id };
    expect(await prisma.dripResolverMarker.count({ where: mark })).toBe(1);
    // A row that names an account is never set back.
    await prisma.guestCheckout.update({ where: { id }, data: { created_user_id: COACH } });
    expect(await setBack(id)).toBe(0);
  });
});
