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
const [ONCE, MONTHLY]: Pack[] = [9900, 4900].map((cents) => ({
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
/** The reader does a thing only when the page says so. */
const says = (sentence: string) => WORDS.includes(sentence);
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
  bank: '**A dispute or an inquiry that is still open:** refund nothing here. Go by [answer-a-dispute.md](answer-a-dispute.md). This payment may never have become a plan: section 3 there says what to do then.',
  decided: 'When the bank has decided, start again at step 1 here.',
  twin: 'Look if that payment has an alert like this one too. Its web checkout id stands under **Metadata**, as `guest_checkout_id` or `tgp_guest_checkout_id`. Compare it with the `web_checkout_id` of the other `WEB_PAID_NO_ACCOUNT` alerts.',
  ask: '3. **Ask for the status of the row.** Send `web_checkout_id` to engineering and ask: "What is the status of this row?"',
  noAnswer:
    'No answer by the end of the day? Refund nothing without it. Write to the buyer that it takes a day longer, and ask again in the morning.',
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
    'Does the buyer have another coach? Then only the coach who sold it is told, "Refund needed": refund that one too.',
  older: 'Does neither say so, or do both? Keep the older one',
  neverKeep: ', but never one that says `refunded` or `disputed`.',
  gone: "**The cause is gone: give the account.** For `login_service`, look at [Supabase's status page](https://status.supabase.com). For the others, ask engineering.",
  again: 'First do step 2 once more: the buyer can have paid again while you waited.',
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
  oneEach: 'Did that refund already settle another alert like this one? Then go by this part.',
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
  /** LS: how often engineering was asked for the status. */
  let letters = 0;
  let guests: GuestCheckoutService;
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
    retrievePaymentIntent: async (id: string) => ({ ...stripe.get(id) }),
    retrieveCharge: async (id: string) => ({ id, payment_intent: id.slice(3), receipt_url: null }),
    pauseSubscriptionCollection: async (a: Json) => void paused.push(a.subscriptionId),
    listOpenInvoices: async () => [],
  };

  /** Pay on the web page of this package: the form, then the card. Stripe's notice comes after. */
  const pays = async (email: string, pack: Pack, { hears = true } = {}): Promise<Json> => {
    const form = {
      ...{ guest_name: 'Ana Buyer', guest_phone: '+14155550100', guest_email: email },
      ...{ idempotency_key: randomUUID() },
      buyer_token: mintBuyerToken(recoverySecretKey(stub(config)), email, pack.token),
    };
    const { payment_intent_id: id } = await guests.createIntent(pack.token, form);
    // The pay page sends name, email and phone with the card.
    const payment = stripe.get(id)!;
    Object.assign(payment, { status: 'succeeded', email, pack, day: Date.now() });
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
  const dispute = async (payment: Json, end: string) => {
    await asks(payment, end === 'warning_closed' ? 'warning_needs_response' : undefined);
    await decides(payment, end);
  };
  const planOf = (payment: Json) => [...stripe.values()].find((o) => o.first === payment.id);
  /** Our id of the web checkout, as Stripe shows it on a payment or on its plan. */
  const checkoutOf = (payment: Json): string =>
    payment.metadata?.guest_checkout_id ?? planOf(payment)?.metadata.tgp_guest_checkout_id;

  /** Step 2 of the page: the other payment of a buyer who paid twice. */
  const secondPayment = (payment: Json, last = false) =>
    (last ? search(payment.email).reverse() : search(payment.email)).find((o) => {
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
    /** The days on which engineering does not answer step 3. */
    silent?: number;
    /** What happens after the look at the payment, and after the first answer of step 3. */
    afterLook?: () => Promise<unknown>;
    afterAnswer?: () => Promise<unknown>;
    /** What happens while the reader waits for the cause to go, on the same day. */
    sameDay?: () => Promise<unknown>;
    /** What happens between the last answer and the command. */
    beforeTries?: () => Promise<unknown>;
    /** LS: while engineering has the letter of the second look (step 3 again). */
    secondLetter?: () => Promise<unknown>;
    /** LS: while engineering is silent. */
    meanwhile?: () => Promise<unknown>;
    /** LS: engineering never answers the letter that asks for five more tries. */
    triesUnheard?: boolean;
    /** LS: a reader who does what the line says each time it is read. */
    literal?: boolean;
    /** LS: of two other payments, the last one is looked at. */
    lastOne?: boolean;
    /** How a refund on its way ends. */
    ends?: string;
  }
  /** The person who got the alert. Gives back what was done, in this order. */
  const follow = async (alert: string, story: Story = {}): Promise<string[]> => {
    const { gone = () => !loginDown, alerts: others = [], ends = 'succeeded' } = story;
    const did: string[] = [];
    let { typo, silent = 0, afterLook, afterAnswer, sameDay } = story;
    let [step, id, evening, again] = [1, alert, false, false];
    /** What step 2 found, and what engineering said in step 3. */
    let other: Json | undefined;
    let [answer, news]: [string, string?] = ['not asked'];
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
      letters += 1;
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
          if (payment.fails > 1 && says(LINES.failedTwice))
            return [...did, 'asked for another way'];
          page('The server makes no account from this payment any more. Look again every day');
          page('Look again every day until the money has arrived.');
          return giveBack(payment, 'refunded again');
        }
        if (payment.dispute === 'open' && says(LINES.bank)) return [...did, 'the dispute page'];
        page('**None of these:** go to step 2.');
        await afterLook?.();
        afterLook = undefined;
        step = 2;
      } else if (step === 2) {
        page('2. **Did the buyer pay twice?**');
        other = secondPayment(payment, story.lastOne);
        if (other) page('**There is one:** the buyer paid twice.');
        else page('**There is none:** the buyer paid once. Go to step 3.');
        if (other) page('of the other `WEB_PAID_NO_ACCOUNT` alerts. Then go to step 3.');
        step = 3;
      } else if (step === 3) {
        // The one look at the row. After the five tries engineering brings the answer.
        if (!news && silent > 0) {
          if (!says(LINES.noAnswer)) return [...did, 'no word'];
          silent -= 1;
          await story.meanwhile?.();
          did.push('no answer: wrote to the buyer');
          continue;
        }
        if (again) await story.secondLetter?.();
        if (says(LINES.ask)) answer = news ?? (await status(copied(id, 'status')));
        news = undefined;
        const twin = other && twinOf(other, others);
        const second =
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
        if (step !== 4) continue;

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
        if (answer === 'converted' && says('**It says `converted`:** done. Do not refund it.'))
          return [...did, 'done'];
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
        if (!again && says(LINES.again)) {
          again = !story.literal;
          step = 2;
          continue;
        }
        page('**For engineering: five more tries.** Only when the owner asks for them:');
        const sent = copied(says(LINES.kept) ? id : alert, 'tries');
        await story.beforeTries?.();
        if (story.triesUnheard) return [...did, /No answer/.test(PART.split('**Give the account.**')[1]) ? 'a word for it' : 'no word: engineering does not answer the second letter'];
        const moved = await setBack(sent);
        did.push(`put back: ${moved}`);
        if (!says(LINES.wait)) return giveBack(payment);
        if (!says(moved ? LINES.moved : LINES.notMoved)) return [...did, 'heard nothing'];
        if (moved) await minutes(10);
        news = await status(sent);
        if (news === 'converted' && says('`converted`: done, as in step 5.'))
          return [...did, 'done'];
        if (news === TERMINAL && says(LINES.failedAgain)) return giveBack(payment);
        if (!says('**Anything else:** do what step 3 says for it.')) return [...did, 'no word'];
        step = 3;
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
    await prisma.coachPackage.create({
      data: { ...base(MONTHLY), name: 'Monthly', billing_type: 'recurring', interval: 'month' },
    });
    await connected(true);
    const quiet = async () => undefined;
    const down = () => {
      if (loginDown) throw new Error('login service is down');
    };
    const admin = {
      createUser: async ({ email }: Json) => {
        asked.push(email);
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
    const packages = new PackagesService(prisma, new SubCoachScopeService(prisma));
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
    loginDown = false;
    for (const list of [told, titles, mails, paused, ended, asked]) list.length = 0;
  });
  afterAll(async () => {
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  // LS round 1 on #1395: roads of my own, judged by the end alone.
  beforeEach(() => {
    letters = 0;
  });
  /** What each payment gave at the end. A plan that runs is said too. */
  const ends = async (payments: Json[]) => {
    const each: string[] = [];
    for (const payment of payments) {
      const where = { stripe_payment_intent_id: payment.id, entitlement_active: true };
      const got = (await prisma.clientPurchase.count({ where })) > 0;
      const back = payment.refund === 'succeeded' || payment.dispute === 'lost';
      each.push(got && back ? 'both' : got ? 'account' : back ? 'money' : 'neither');
    }
    return each.sort();
  };
  /** Reads what "A client paid twice" rang, after everything else. */
  const rest = async (web: string[]) => {
    await sweep();
    const rang = (await alerts('ONE_TIME_PAID_TWICE')) as Json[];
    const settled = new Set<string>();
    for (const twice of rang) await settle(twice, web, settled);
    return rang.length;
  };
  const show = (what: string, ...more: unknown[]) =>
    process.stdout.write(`LSROAD ${what} => ${more.map((m) => JSON.stringify(m)).join(' ')}\n`);

  it.each(PACKS)('a0 paid again while the owner waits for the service, %s', async (n, pack) => {
    const email = ana();
    const first = await stranded(email, pack);
    let second: Json = {};
    const sameDay = async () => {
      loginDown = false;
      second = await pays(email, pack);
      await minutes(1);
    };
    const did = await follow(first.id, { sameDay });
    const rang = await rest([first.id]);
    show(`a0 ${n}`, did, rang, await ends([first.payment, second]));
    expect(await ends([first.payment, second])).toEqual(['account', 'money']);
    expect(await charging(email)).toEqual([]);
  });
  it.each(PACKS)(
    'a1 the service is back, and Ana pays again while engineering has the letter for the five tries, %s',
    async (n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      loginDown = false;
      let second: Json = {};
      const beforeTries = async () => {
        second = await pays(email, pack);
        await minutes(1);
      };
      const did = await follow(first.id, { beforeTries });
      const rang = await rest([first.id]);
      show(`a1 ${n}`, did, rang, await ends([first.payment, second]), await has(email));
      expect(await ends([first.payment, second])).toEqual(['account', 'money']);
    },
  );
  it.each(PACKS)(
    'a2 the service is back, and Ana pays again while engineering has the second look at the row, %s',
    async (n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      loginDown = false;
      let second: Json | undefined;
      const later = async () => {
        if (second) return;
        second = await pays(email, pack);
        await minutes(1);
      };
      // Over a page without a second letter the same moment is the one before the tries.
      const did = await follow(first.id, { secondLetter: later, beforeTries: later });
      const rang = await rest([first.id]);
      show(`a2 ${n}`, did, rang, await ends([first.payment, second!]), await has(email));
      expect(await ends([first.payment, second!])).toEqual(['account', 'money']);
    },
  );
  it.each(PACKS)(
    'a3 while the owner waits for the service Ana pays again and has it, then a late notice makes the first one too, %s',
    async (n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      let second: Json = {};
      const sameDay = async () => {
        loginDown = false;
        second = await pays(email, pack);
        await minutes(1);
        await lateNotice(first.payment);
      };
      const did = await follow(first.id, { sameDay });
      const rang = await rest([first.id]);
      show(`a3 ${n}`, did, rang, await ends([first.payment, second]), await has(email));
      expect(await ends([first.payment, second])).toEqual(['account', 'money']);
    },
  );
  it.each(PACKS)(
    'a4 the same while engineering does not answer for a day, %s',
    async (n, pack) => {
      const email = ana();
      const first = await stranded(email, pack);
      let second: Json = {};
      const meanwhile = async () => {
        loginDown = false;
        second = await pays(email, pack);
        await minutes(1);
        await lateNotice(first.payment);
        loginDown = false;
      };
      const did = await follow(first.id, { silent: 1, meanwhile });
      const rang = await rest([first.id]);
      show(`a4 ${n}`, did, rang, await ends([first.payment, second]), await has(email));
      expect(await ends([first.payment, second])).toEqual(['account', 'money']);
    },
  );
  it('a5 nobody waited, nobody paid again: how often engineering is asked before the account is there', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    const did = await follow(id);
    show('a5', did, letters);
    expect(await has(email)).toEqual(ACCOUNT);
  });
  it('a6 whoever does the line "First do step 2 once more" each time it is read comes to an end', async () => {
    const email = ana();
    const { id } = await stranded(email, ONCE);
    loginDown = false;
    const did = await follow(id, { literal: true });
    show('a6', did, letters);
    expect(did).not.toContain('no end');
  });

  const BLIND: Array<[string, (row: { id: string; payment: Json }) => Promise<unknown>]> = [
    ['stopped', async () => undefined],
    ['put back, not tried yet', ({ id }) => setBack(id)],
    [
      'taken up and dropped (paid)',
      ({ id }) =>
        prisma.guestCheckout.update({
          where: { id },
          data: { status: 'paid', created_at: new Date(Date.now() - 180_000) },
        }),
    ],
    ['converted by a late notice', ({ payment }) => lateNotice(payment)],
  ];
  it.each(BLIND.flatMap(([name, act]) => PACKS.map(([n, pack]) => [name, n, act, pack] as const)))(
    'b1 engineering never answers and the owner gives the money back without the look, %s, %s: the money, no package, no charge',
    async (name, n, act, pack) => {
      const email = ana();
      const row = await stranded(email, pack);
      await act(row);
      await refund(row.payment);
      loginDown = false;
      await notice(row.payment.id);
      await minutes(6);
      expect(await setBack(row.id)).toBe(0);
      show(`b1 ${name}, ${n}`, await ends([row.payment]), await has(email));
      expect(await ends([row.payment])).toEqual(['money']);
      expect(await charging(email)).toEqual([]);
    },
  );
  it.each(PACKS)('b1 the same when Ana paid twice, %s: one of each', async (n, pack) => {
    const email = ana();
    const first = await stranded(email, pack);
    loginDown = false;
    const second = await pays(email, pack);
    await minutes(1);
    await lateNotice(first.payment);
    await refund(first.payment);
    show(`b1 twice ${n}`, await ends([first.payment, second]));
    expect(await ends([first.payment, second])).toEqual(['account', 'money']);
    expect(await charging(email)).toEqual([]);
  });
  it('b2 engineering does not answer the letter that asks for five more tries: the page has a word for it', async () => {
    const { id } = await stranded(ana(), ONCE);
    loginDown = false;
    const did = await follow(id, { triesUnheard: true });
    show('b2', did);
    expect(did).toEqual(['a word for it']);
  });

  const ORDERS = [
    [0, 1, 2, 3],
    [1, 0, 2, 3],
    [2, 3, 0, 1],
    [3, 1, 2, 0],
  ];
  it.each(ORDERS.flatMap((order) => [false, true].map((lastOne) => [order, lastOne] as const)))(
    'c1 three payments, two with this alert, the third made the account, read in the order %j, looking at the last one first %s',
    async (order, lastOne) => {
      const email = ana();
      const rows = [await stranded(email, ONCE), await stranded(email, ONCE)];
      loginDown = false;
      const third = await pays(email, ONCE);
      await minutes(1);
      await sweep();
      const twice = (await alerts('ONE_TIME_PAID_TWICE')) as Json[];
      expect(twice).toHaveLength(2);
      const web = rows.map((row) => row.id);
      const settled = new Set<string>();
      const read = [
        ...rows.map((row, n) => () => follow(row.id, { alerts: [web[1 - n]], lastOne })),
        ...twice.map((alert) => () => settle(alert, web, settled)),
      ];
      const did: string[][] = [];
      for (const n of order) did.push(await read[n]());
      const all = [...rows.map((row) => row.payment), third];
      show(`c1 ${order.join('')} ${lastOne}`, did, await ends(all));
      expect(await ends(all)).toEqual(['account', 'money', 'money']);
    },
  );
  it.each(PACKS)('c2 paid once, and the buyer has another coach by now, %s: the money', async (n, pack) => {
    const email = ana();
    const { id, payment } = await stranded(email, pack);
    const lee = randomUUID();
    await prisma.user.create({
      data: {
        ...{ id: lee, supabase_id: lee, email: `lee-${lee}@example.com` },
        ...{ name: 'Lee Coach', role: 'coach' },
      },
    });
    await client(email, lee);
    loginDown = false;
    const did = await follow(id);
    show(`c2 ${n}`, did, await ends([payment]));
    expect(await ends([payment])).toEqual(['money']);
    expect(await charging(email)).toEqual([]);
  });
  it('c3 this payment made the plan too, Ana paid twice, and its refund fails twice: that plan charges no more', async () => {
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
    const did = await follow(first.id);
    const plan = planOf(first.payment)!.id;
    show('c3', did, paused.includes(plan) || ended.includes(plan));
    expect([...paused, ...ended]).toContain(plan);
  });
});
