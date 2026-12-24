/**
 * PAID-NO-ACCOUNT-BE: "A client paid on the web and has no account" in docs/runbooks/money-alerts.md,
 * followed to the letter on a real database.
 *
 * Ana pays on Kim's web pay page and the login service is down. `follow` is the person who gets the
 * alert: it does a thing only when the page says so, in these words, so a sentence that is missing
 * changes what is done or what Ana has at the end. The two database commands are run as they stand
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
  back: '**Refunded in full, or a dispute that was lost or accepted:** the buyer has the money. Nothing is left to do.',
  pending:
    '**A refund in progress:** press nothing. Look again every day until it has arrived or failed.',
  failed:
    '**A refund that failed:** refund the payment again, in full. The server makes no account from this payment any more. Look again every day until the money has arrived.',
  bank: '**A dispute or an inquiry that is still open:** refund nothing here. Go by [answer-a-dispute.md](answer-a-dispute.md). This payment may never have become a plan: section 3 there says what to do then.',
  twin: 'Look if that payment has an alert like this one too. Its web checkout id stands under **Metadata**, as `guest_checkout_id` or `tgp_guest_checkout_id`. Compare it with the `web_checkout_id` of the other `WEB_PAID_NO_ACCOUNT` alerts.',
  ask: '3. **Ask for the status of the row.** Send `web_checkout_id` to engineering and ask: "What is the status of this row?"',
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
  older: 'Does neither say so, or do both? Keep the older one.',
  giveAccount:
    '**Give the account.** Send `web_checkout_id` to engineering and ask for five more tries.',
  wait: 'Refund nothing until engineering tells you the new status, about ten minutes later:',
  moved:
    '**One row changed:** the server tries again within two minutes. After about ten minutes, run the first command again and tell the owner the status.',
  notMoved:
    '**No row changed:** the id is wrong, or something happened since the alert. Change nothing else. Run the first command and tell the owner what it says.',
  failedAgain:
    '`conversion_failed_terminal`: the five new tries failed as well. Give the money back.',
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

(DB_URL ? describe : describe.skip)('LS round 2: every status of the row, and every road, to its end', () => {
  const url = DB_URL.replace('connection_limit=1', 'connection_limit=5');
  const prisma = new PrismaService({ datasources: { db: { url } } });
  const events = sentryEvents();
  const stripe = new Map<string, Json>();
  const paused: string[] = [];
  const logins = new Map<string, string>();
  const told: string[] = [];
  const mails: Json[] = [];
  let loginDown = false;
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
    await tell('charge.refund.updated', payment, { id: `re_${payment.id}`, status });
  };
  /** The bank asks, and may decide. */
  const dispute = async (payment: Json, end?: 'won' | 'lost') => {
    payment.dispute = end ?? 'open';
    const id = `dp_${payment.id}`;
    const asks = { id, status: 'needs_response', reason: 'general' };
    await tell('charge.dispute.created', payment, asks);
    if (end) await tell('charge.dispute.closed', payment, { id, status: end });
  };
  /** Our id of the web checkout, as Stripe shows it on a payment or on its plan. */
  const checkoutOf = (payment: Json): string => {
    const plan = [...stripe.values()].find((o) => o.first === payment.id);
    return payment.metadata?.guest_checkout_id ?? plan?.metadata.tgp_guest_checkout_id;
  };

  /** Step 2 of the page: the other payment of a buyer who paid twice. */
  const secondPayment = (payment: Json) =>
    search(payment.email).find((o) => {
      if (o === payment || o.pack !== payment.pack) return false;
      const over = o.status !== 'succeeded' || o.dispute || (o.refund && o.refund !== 'failed');
      if (
        over &&
        says(
          'Do not count a payment that failed, was refunded in full, has a refund in progress or has a dispute.',
        )
      )
        return false;
      return !(o.day < payment.day - DAY && says('from the day before this one or later.'));
    });

  interface Story {
    /** Is the cause gone when the reader looks. */
    gone?: () => boolean;
    /** The ids of the other alerts like this one. */
    alerts?: string[];
    /** The id is copied badly, once: into the first or into the second command. */
    typo?: 'status' | 'tries';
    /** What happens after the look at the payment, and after the first answer of step 3. */
    afterLook?: () => Promise<unknown>;
    afterAnswer?: () => Promise<unknown>;
    /** How a refund on its way ends. */
    ends?: string;
  }
  /** The person who got the alert. Gives back what was done, in this order. */
  const follow = async (alert: string, story: Story = {}): Promise<string[]> => {
    const { gone = () => !loginDown, alerts: others = [], ends = 'succeeded' } = story;
    const did: string[] = [];
    let [id, kept, evening, typo] = [alert, false, false, story.typo];
    const copied = (into: Story['typo']) => {
      if (typo !== into) return id;
      typo = undefined;
      return id.slice(1);
    };
    const giveBack = async (payment: Json, which = 'refund') => {
      if (!says('**Give the money back.** Refund the payment in full in the Dashboard.'))
        return [...did, 'no word'];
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
    // Steps lead back to earlier ones. Whoever only goes round finds no end.
    for (let round = 0; round < 6; round += 1) {
      const payment = paymentOf(search(id));

      page('One person does all the steps, in this order.');
      page('1. **Find the payment** with `web_checkout_id`, as above.');
      page('Now take the line that fits:');
      const back = payment.refund === 'succeeded' || payment.dispute === 'lost';
      if (back && says(LINES.back)) return [...did, 'nothing left'];
      if (payment.refund === 'pending' && says(LINES.pending)) {
        await refundEnds(payment, ends);
        did.push('waited for the refund');
        continue;
      }
      if (payment.refund === 'failed' && says(LINES.failed))
        return giveBack(payment, 'refunded again');
      if (payment.dispute === 'open' && says(LINES.bank)) return [...did, 'the dispute page'];
      page('**None of these:** go to step 2.');
      if (round === 0) await story.afterLook?.();

      page('2. **Did the buyer pay twice?**');
      const other = kept ? undefined : secondPayment(payment);
      if (other) page('**There is one:** the buyer paid twice.');
      else if (!kept) page('**There is none:** the buyer paid once. Go to step 3.');
      const theirs = other && checkoutOf(other);
      const twin = theirs && others.includes(theirs) && says(LINES.twin) && theirs;
      if (other) page('of the other `WEB_PAID_NO_ACCOUNT` alerts. Then go to step 3.');

      // Step 3, the one look at the row.
      let answer = says(LINES.ask) ? await status(copied('status')) : 'not asked';
      const both = twin && says('Do both payments have an alert? Send both ids.');
      const second = both ? await status(twin) : undefined;
      page('The answer is one word for each id. Do what stands beside it:');
      if (round === 0) await story.afterAnswer?.();
      if (answer === 'no such row' && says(LINES.noRow)) {
        did.push('copied it again');
        continue;
      }
      if (
        [answer, second].some((now) => now === 'paid' || now === RETRYABLE) &&
        says(LINES.tries)
      ) {
        await minutes(10);
        did.push('waited');
        continue;
      }
      if (answer === 'refunded') {
        page(LINES.refunded);
        continue;
      }
      if (answer === 'disputed') {
        page('`disputed`: the bank asked for the money, and the server makes no account from this');
        if (payment.dispute === 'won' && says(LINES.won)) return giveBack(payment);
        if (says('Is it still open, or was it lost? Go back to step 1.')) continue;
      }
      if ([answer, second].includes('converted')) page(LINES.converted);
      if ([answer, second].includes(TERMINAL)) page(LINES.stopped);

      page('4. **Paid twice: give one back first,** as under "Give the money back" below.');
      page('below. Paid once? Go to step 5.');
      if (other && !twin && says(LINES.onlyThis)) return giveBack(payment, 'refund this one');
      if (other && twin && says('**Both have an alert:** keep one, and give the other one back.')) {
        const made = [answer, second].map((now) => now === 'converted');
        const older = !says(LINES.older) || payment.day <= other.day;
        const byRow = made[0] !== made[1] && says('Keep the one that says `converted`.');
        const keepThis = byRow ? made[0] : older;
        const [stays, goes] = keepThis ? [payment, other] : [other, payment];
        await giveBack(goes, `refund the ${goes.day > stays.day ? 'newer' : 'older'} one`);
        if (!keepThis) [id, answer] = [twin, second ?? answer];
        kept = true;
        if (!says('Then do step 5 for the one you keep, and for that one alone.')) return did;
      }

      page(
        '5. **Paid once, or the payment you keep.** Take the first line that fits, and only that',
      );
      page('and only that one:');
      if (answer === 'converted' && says('**It says `converted`:** done. Do not refund it.'))
        return [...did, 'done'];
      const mine = paymentOf(search(id));
      if (!gone()) {
        if (!evening && says('Do step 3 once more before you press.')) {
          evening = true;
          continue;
        }
        const now = says(
          '**The cause is still there at the end of the day: give the money back.**',
        );
        return now ? giveBack(mine) : [...did, 'no word'];
      }
      if (!says('**The cause is gone: give the account.**') || !says(LINES.giveAccount))
        return [...did, 'no word'];
      page('**For engineering: five more tries.** Only when the owner asks for them:');
      const sent = copied('tries');
      const moved = await setBack(sent);
      did.push(`put back: ${moved}`);
      if (!says(LINES.wait)) return giveBack(mine);
      if (!says(moved ? LINES.moved : LINES.notMoved)) return [...did, 'heard nothing'];
      if (moved) await minutes(10);
      const news = await status(sent);
      if (news === 'converted' && says('`converted`: done, as in step 5.')) return [...did, 'done'];
      if (news === TERMINAL && says(LINES.failedAgain)) return giveBack(mine);
      if (!says('**Anything else:** do what step 3 says for it.')) return [...did, 'no word'];
      if (news === 'no such row') did.push('copied it again');
    }
    return [...did, 'no end'];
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
  /** A client of TGP, with a customer at Stripe from an earlier plan. */
  const client = async () => {
    const [id, email] = [randomUUID(), ana()];
    logins.set(email, id);
    await prisma.user.create({
      data: { id, supabase_id: id, email, name: 'Ana Buyer', role: 'student', coach_id: COACH },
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
    // Production pauses a plan that was refunded in full here (dunning-v2 pauseAfterFullRefund).
    const pausing = {
      pauseAfterFullRefund: async (id: string) => {
        const { stripe_subscription_id } = await prisma.clientPurchase.findUniqueOrThrow({
          where: { id },
        });
        paused.push(stripe_subscription_id!);
      },
    };
    const inbox = { createNotification: async (n: Json) => void told.push(n.body) };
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
    for (const list of [told, mails, paused]) list.length = 0;
  });
  afterAll(async () => {
    await prisma.$disconnect();
    jest.restoreAllMocks();
  });

  /** What each payment gave the buyer at the end, and what is wrong with it. */
  const wrong = async (payments: Json[]): Promise<string[]> => {
    const bad: string[] = [];
    let kept = 0;
    for (const [n, payment] of payments.entries()) {
      const bought = await prisma.clientPurchase.count({
        where: { stripe_payment_intent_id: payment.id, entitlement_active: true },
      });
      kept += bought;
      const back = payment.refund === 'succeeded' || payment.dispute === 'lost';
      if (bought > 0 && back) bad.push(`payment ${n + 1}: both`);
      if (bought === 0 && !back) bad.push(`payment ${n + 1}: neither`);
      const plan = [...stripe.values()].find((o) => o.first === payment.id);
      if (plan && bought === 0 && !paused.includes(plan.id))
        bad.push(`payment ${n + 1}: no plan, and charged again next month`);
    }
    if (kept > 1) bad.push('two packages');
    return bad;
  };
  const partly = async (payment: Json) => {
    const amount = payment.pack.cents;
    const data = [{ id: `re_part_${payment.id}`, amount: 1000, status: 'succeeded' }];
    await tell('charge.refunded', payment, {
      ...{ id: `ch_${payment.id}`, amount, amount_refunded: 1000 },
      refunds: { data, has_more: false },
    });
  };
  type Row = { id: string; payment: Json };
  const STATES: Array<[string, (row: Row) => Promise<unknown>, string?]> = [
    ['stopped', async () => undefined],
    ['put back, nobody said so', ({ id }) => setBack(id)],
    [
      'taken up and dropped (paid)',
      ({ id }) =>
        prisma.guestCheckout.update({
          where: { id },
          data: { status: 'paid', created_at: new Date(Date.now() - 180_000) },
        }),
    ],
    ['converted', ({ payment }) => lateNotice(payment)],
    ['refunded', ({ payment }) => refund(payment)],
    ['a refund on its way, it arrives', ({ payment }) => refund(payment, 'pending')],
    ['a refund on its way, it fails', ({ payment }) => refund(payment, 'pending'), 'failed'],
    [
      'a refund that failed',
      async ({ payment }) => {
        await refund(payment, 'pending');
        await refundEnds(payment, 'failed');
      },
    ],
    ['a dispute that was won', ({ payment }) => dispute(payment, 'won')],
    ['a dispute that was lost', ({ payment }) => dispute(payment, 'lost')],
    ['a part given back', ({ payment }) => partly(payment)],
  ];
  const OTHERS = ['paid once', 'paid again', 'two alerts', 'two alerts, the other one first'];
  const ROADS = STATES.flatMap(([state, act, ends]) =>
    OTHERS.flatMap((other) =>
      PACKS.flatMap(([name, pack]) =>
        [true, false].map((gone) => ({
          ...{ title: `${state} / ${other} / ${name} / ${gone ? 'gone' : 'still down'}` },
          ...{ act, ends, other, pack, gone },
        })),
      ),
    ),
  );
  it.each(ROADS)('m $title', async ({ title, act, ends, other, pack, gone }) => {
    const email = ana();
    const first = await stranded(email, pack);
    const rows = [first];
    if (other === 'paid again') {
      loginDown = false;
      const payment = await pays(email, pack);
      await minutes(1);
      rows.push({ id: checkoutOf(payment), payment });
    } else if (other !== 'paid once') rows.push(await stranded(email, pack));
    await act(first);
    loginDown = !gone;
    const read = other.startsWith('two alerts') ? [...rows] : [first];
    if (other.endsWith('first')) read.reverse();
    const did: string[] = [];
    // One person, one alert after the other.
    for (const row of read) {
      const others = read.filter((r) => r !== row).map((r) => r.id);
      did.push(...(await follow(row.id, { alerts: others, ends, gone: () => gone })), '|');
    }
    const bad = await wrong(rows.map((r) => r.payment));
    process.stdout.write(`ROAD ${title} => ${did.join(', ')} => ${bad.join('; ') || 'right'}\n`);
    if (did.includes('no end') || did.includes('no word')) bad.push('no end');
    expect(bad).toEqual([]);
  });

  /** "A client paid twice", as far as these two alerts need it, in its own words. */
  const TWICE = runbook('money-alerts.md')
    .split('## A client paid twice')[1]
    .split('\n## ')[0]
    .replace(/\s+/g, ' ');
  it('x1 the payment of the alert made the account first, and the second one after it: one refund for both alerts', async () => {
    const email = ana();
    loginDown = true;
    const one = await pays(email, ONCE, { hears: false });
    const row = { stripe_payment_intent_id: one.id };
    await prisma.guestCheckout.updateMany({
      where: row,
      data: { created_at: new Date(Date.now() - 120_000) },
    });
    await poll.runOnce();
    await minutes(4);
    const web = await alerts();
    expect(web).toHaveLength(1);
    // Ana hears nothing and pays again. Then Stripe's notice of the first one gets through.
    const two = await pays(email, ONCE);
    await lateNotice(one);
    const id = (await prisma.guestCheckout.findFirstOrThrow({ where: row })).id;
    expect([await look(id), await look(checkoutOf(two))]).toEqual(['converted', 'converted']);
    expect(web[0]!.web_checkout_id).toBe(id);
    expect(await has(email)).toMatchObject({ packages: 2 });
    const did = await follow(id);
    expect(did).toEqual(['refund this one']);
    // The other alert of the same night, read after it.
    const marks = await prisma.dripResolverMarker.findMany({
      where: { purchase_id: { in: [id, checkoutOf(two)] } },
      select: { purpose: true, purchase_id: true },
    });
    process.stdout.write(
      `X1 marks ${JSON.stringify(marks.map((m) => [m.purpose, m.purchase_id === id ? 'one' : 'two']))}\n`,
    );
    const named = marks.find((m) => m.purpose !== 'web_paid_no_account')!.purchase_id;
    const toNextPart = named === id && TWICE.includes('with the id of `paid_twice_id`?** Go by the next part,');
    const goesOn =
      TWICE.includes('press nothing more, unless it was refunded for another alert (step 3, last line).') &&
      TWICE.includes('**More than one alert for this client and package, whatever `purchase_id` they carry:** one refund for each alert') &&
      TWICE.includes('give back exactly each `paid_twice_id`. A refund made for the other alert is no reason to stop.');
    if (!toNextPart && goesOn) await refund(named === id ? one : two);
    expect({ named: named === id ? 'the alerted one' : 'the other one', ...(await has(email)) }).toMatchObject({
      packages: 1,
      refunds: 1,
    });
  });

  it('x2 the kept one is the other alert, and the reader sends the id of the alert in hand: the account all the same', async () => {
    const email = ana();
    const [older, newer] = [await stranded(email, ONCE), await stranded(email, ONCE)];
    loginDown = false;
    // Step 4 gave the newer one back. Step 5 says: send `web_checkout_id`.
    await refund(newer.payment);
    expect([await setBack(newer.id), await look(newer.id)]).toEqual([0, 'refunded']);
    // "Anything else: do what step 3 says" -> step 1 -> "Refunded in full: nothing is left to do."
    expect(await follow(newer.id, { alerts: [older.id] })).toEqual(['nothing left']);
    expect(await has(email)).toEqual({ ...ACCOUNT, refunds: 1 });
  });
});
