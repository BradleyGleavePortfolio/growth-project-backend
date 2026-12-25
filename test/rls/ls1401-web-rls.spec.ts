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
    '**Not paid, which can be when `stopped_at` is `stripe`:** TGP has no money. Refund nothing and ask for nothing. Look once more the next day. Still not paid? Then nothing is left to do: if the buyer pays after all, the server makes the account by itself.',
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

(DB_URL ? describe : describe.skip)('LS-1401-1 attack, the web payment', () => {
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
    retrieveSubscription: async (id: string) => ({ ...stripe.get(id), status: 'active' }),
    retrievePaymentIntent: async (id: string) => {
      if (stripeDown) throw new Error('Stripe does not answer');
      return { ...stripe.get(id) };
    },
    retrieveCharge: async (id: string) => ({ id, payment_intent: id.slice(3), receipt_url: null }),
    pauseSubscriptionCollection: async (a: Json) => void paused.push(a.subscriptionId),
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
  const say = (label: string, value: unknown) =>
    process.stdout.write(`LS| ${label}: ${JSON.stringify(value)}\n`);
  const rowOf = (payment: Json) =>
    prisma.guestCheckout.findFirstOrThrow({ where: { stripe_payment_intent_id: payment.id } });

  it('b1 the subscription was canceled at Stripe first, as the page says, and then the buyer goes to the bank', async () => {
    const email = ana();
    const { payment } = await stranded(email, MONTHLY);
    const plan = planOf(payment)!;
    ended.push(plan.id);
    // Stripe's own rule: a canceled subscription can change its metadata and cancellation details only.
    const pause = jest.spyOn(api, 'pauseSubscriptionCollection').mockImplementation(async (a) => {
      if (ended.includes(a.subscriptionId))
        throw Object.assign(new Error('A canceled subscription can only update its details'), {
          httpStatus: 400,
        });
      paused.push(a.subscriptionId);
    });
    const answers: string[] = [];
    for (let n = 0; n < 4; n += 1)
      answers.push(await asks(payment).then(() => 'taken', (err: Error) => err.message));
    pause.mockRestore();
    const { status, disputed_at } = await rowOf(payment);
    const notes = told.filter((body) => /bank opened a dispute/.test(body)).length;
    say('b1', { answers, status, disputed: !!disputed_at, notes, charging: await charging(email) });
    expect({ status, notes }).toEqual({ status: 'disputed', notes: 1 });
    expect(answers).toEqual(['taken', 'taken', 'taken', 'taken']);
  });

  it('b7 a person ends the plan at Stripe and gives the money back in the same step there (the same on main)', async () => {
    const email = ana();
    const { payment } = await stranded(email, MONTHLY);
    ended.push(planOf(payment)!.id);
    const pause = jest.spyOn(api, 'pauseSubscriptionCollection').mockImplementation(async (a) => {
      if (ended.includes(a.subscriptionId))
        throw Object.assign(new Error('A canceled subscription can only update its details'), {
          httpStatus: 400,
        });
      paused.push(a.subscriptionId);
    });
    told.length = 0;
    const answers: string[] = [];
    for (let n = 0; n < 3; n += 1)
      answers.push(await refund(payment).then(() => 'taken', (err: Error) => err.message));
    pause.mockRestore();
    const { status } = await rowOf(payment);
    say('b7', { answers, status, told: told.length });
    expect({ status, answers }).toEqual({ status: 'refunded', answers: ['taken', 'taken', 'taken'] });
  });

  it('b2 two machines at the last look at the same moment, five times: one alert for each payment', async () => {
    const other = Reflect.construct(LostWebhookReconcileService, [prisma, api, guests]);
    const counts: number[] = [];
    for (let n = 0; n < 5; n += 1) {
      const email = ana();
      const payment = await pays(email, ONCE, { hears: false });
      const where = { stripe_payment_intent_id: payment.id };
      const created_at = new Date(Date.now() - 120_000);
      await prisma.guestCheckout.updateMany({ where, data: { created_at } });
      stripeDown = true;
      const before = (await alerts()).length;
      for (let i = 0; i < 5; i += 1) await Promise.all([poll.runOnce(), other.runOnce()]);
      stripeDown = false;
      counts.push((await alerts()).length - before);
      expect((await rowOf(payment)).status).toBe(TERMINAL);
    }
    say('b2', counts);
    expect(counts).toEqual([1, 1, 1, 1, 1]);
  });

  it.each([
    ['unread, unread, read, read, read', [1, 1, 0, 0, 0], 0],
    ['read four times, the last one unread', [0, 0, 0, 0, 1], 1],
  ] as const)('b3 the last look decides who hears of it: %s', async (_n, looks, rings) => {
    const payment = await pays(ana(), MONTHLY, { hears: false, status: 'processing' });
    const where = { stripe_payment_intent_id: payment.id };
    const plan = planOf(payment)!;
    const open = jest
      .spyOn(api, 'retrieveSubscription')
      .mockImplementation(async (id) => ({ ...stripe.get(id), status: 'incomplete' }) as never);
    const created_at = new Date(Date.now() - 120_000);
    await prisma.guestCheckout.updateMany({ where, data: { created_at } });
    for (const down of looks) {
      stripeDown = down === 1;
      await poll.runOnce();
    }
    stripeDown = false;
    for (let i = 0; i < 2; i += 1) await poll.runOnce();
    open.mockRestore();
    const rang = (await alerts()).length; // a look at the alerts empties the list
    say(`b3 ${_n}`, [plan.id.slice(0, 3), rang, (await rowOf(payment)).status]);
    expect(rang).toBe(rings);
    expect((await rowOf(payment)).status).toBe(TERMINAL);
  });

  it.each(PACKS)(
    'b4 the bank takes a payment back while its account is being made, %s, and Stripe tells it again and again: no package, no charge, one notice',
    async (_n, pack) => {
      const email = ana();
      const payment = await pays(email, pack, { hears: false });
      meanwhile = () => Promise.all([asks(payment), asks(payment), asks(payment)]);
      await notice(payment.id);
      await minutes(6);
      await notice(payment.id).catch(() => undefined);
      await minutes(2);
      const notes = told.filter((body) => /bank opened a dispute/.test(body)).length;
      const got = { ...(await has(email)), charging: await charging(email), notes };
      say(`b4 ${_n}`, { got, status: (await rowOf(payment)).status, alerts: (await alerts()).length });
      expect(got).toMatchObject({ packages: 0, mails: 0, charging: [], notes: 1 });
      expect((await rowOf(payment)).status).toBe('disputed');
    },
  );

  /** A day and more later: the web checkout was open for 24 hours (CHECKOUT_TTL_MS). */
  const daysLater = (payment: Json) =>
    prisma.guestCheckout.updateMany({
      where: { stripe_payment_intent_id: payment.id },
      data: { expires_at: new Date(Date.now() - 3_600_000) },
    });

  it.each([
    ['within the 24 hours of the checkout', false],
    ['after them', true],
  ])('b5 the page says "Not paid ... if the buyer pays after all, the server makes the account by itself": the buyer pays %s', async (_n, late) => {
    page('if the buyer pays after all, the server makes the account by itself.');
    const email = ana();
    const { id, payment } = await unseen(email, ONCE, 'processing');
    expect(await alerts()).toHaveLength(1);
    expect(await follow(id)).toEqual(['not paid']);
    if (late) await daysLater(payment);
    payment.status = 'succeeded';
    await notice(payment.id);
    await minutes(6);
    for (let i = 0; i < 7; i += 1) await poll.runOnce();
    const rang = (await alerts()).length;
    say(`b5 ${_n}`, { has: await has(email), status: await look(id), rang, told: told.length });
    expect(await has(email)).toEqual(ACCOUNT);
  });

  it('b6 no outage at all: a bank debit that Stripe settles four days later (the same on main)', async () => {
    const email = ana();
    const payment = await pays(email, ONCE, { hears: false, status: 'processing' });
    const created_at = new Date(Date.now() - 120_000);
    const where = { stripe_payment_intent_id: payment.id };
    await prisma.guestCheckout.updateMany({ where, data: { created_at } });
    for (let i = 0; i < 7; i += 1) await poll.runOnce();
    await daysLater(payment);
    payment.status = 'succeeded';
    await notice(payment.id);
    await minutes(6);
    const rang = (await alerts()).length;
    say('b6', { has: await has(email), status: (await rowOf(payment)).status, rang, told: told.length });
    expect((await has(email)).account || rang > 0).toBe(true);
  });
});
