// #661 settlement on real PostgreSQL (C-661-12: the AUD-OPUS-661R5-117 probe, plus
// B-661-3, B-661-9 and C-661-11 in round 6, the B-661-3 list boundary in round 7). Real
// handler, PurchaseFanoutService, PartialRefundDecisionService, CheckoutService and Prisma
// on the full schema: xmin, row locks and P2025 are the database's own. Gated on
// MWB3_TEST_DATABASE_URL (mwb-3-live-tests). B-661R2-120: the native first grant erases the
// spent sheet credentials (B-661-14 / B-661-15, the AUD-SOL-661D-120 acceptance cases) and the
// C-661-2 backfill (scripts/clear-spent-payment-credentials.ts) keeps every payable attempt.
import { ServiceUnavailableException } from '@nestjs/common';
import type { Prisma } from '@prisma/client';
import { BillingService } from '../src/billing/billing.service';
import { CheckoutWebhookHandlerService } from '../src/checkout/checkout-webhook-handler.service';
import { CheckoutService } from '../src/checkout/checkout.service';
import { PurchaseSplitHandlerService } from '../src/checkout/purchase-split-handler.service';
import { SubscriptionCheckoutService } from '../src/checkout/subscription-checkout.service';
import * as startGuard from '../src/checkout/unclear-attempt-guard';
import {
  StripeConnectApiService,
  type StripeSubscriptionCheckoutObject,
} from '../src/connect/stripe-connect-api.service';
import { PurchaseFanoutService } from '../src/packages/purchase-fanout.service';
import { PrismaService } from '../src/prisma.service';
import { PartialRefundDecisionService } from '../src/regimes/partial-refund-decision.service';
import { clearSpentPaymentCredentials } from '../scripts/clear-spent-payment-credentials';
import { matchWhere } from './support/b-recur-fakes';
import { bootstrapTestSchema } from './utils/bootstrap-test-schema';
import { resetPublicSchema } from './utils/reset-public-schema';

const DB_URL = process.env.MWB3_TEST_DATABASE_URL || '';
const liveDescribe = DB_URL ? describe : describe.skip;
const [CLIENT, COACH, PKG] = ['l661-client', 'l661-coach', 'l661-pkg'];
class StripeStub extends StripeConnectApiService {
  status = 'requires_payment_method';
  retrievePaymentIntent = jest.fn(async (id: string) => ({ id, status: this.status }));
}
type Ev = { id: string; type: string; data: { object: Record<string, unknown> } };
let seq = 0;
const ev = (type: string, id: string, rest: Record<string, unknown> = {}): Ev => ({
  id: `evt_l661_${(seq += 1)}`,
  type,
  data: { object: { id, ...rest } },
});
function deferred() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((r) => (open = r));
  return { open, opened };
}
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
// Partial doubles of CheckoutService's collaborators (packages, Connect state, fees, contracts).
const wire = <T>(value: object): T => value as T;
// Answers the purchase reads that name no order in an adversarial legal order: findMany
// newest first, findFirst oldest first. Reads with an explicit order are unchanged.
function legalOrder<T extends object>(client: T): T {
  return new Proxy(client, {
    get(target, key) {
      const value: unknown = Reflect.get(target, key);
      if (key !== 'clientPurchase' || !value || typeof value !== 'object') {
        return typeof value === 'function' ? value.bind(target) : value;
      }
      return new Proxy(value, {
        get(delegate, method) {
          const fn: unknown = Reflect.get(delegate, method);
          if (typeof fn !== 'function') return fn;
          if (method !== 'findFirst' && method !== 'findMany') return fn.bind(delegate);
          const created_at = method === 'findFirst' ? 'asc' : 'desc';
          return (args: { orderBy?: unknown } = {}) =>
            fn.call(delegate, { ...args, orderBy: args.orderBy ?? { created_at } });
        },
      });
    },
  });
}

liveDescribe('#661 settlement on real PostgreSQL', () => {
  let prisma: PrismaService;
  let handler: CheckoutWebhookHandlerService;
  let fanout: PurchaseFanoutService;
  let decisions: PartialRefundDecisionService;
  const stripe = new StripeStub();
  const inTx = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    prisma.$transaction(fn, { timeout: 30_000, maxWait: 10_000 });
  async function deliver(e: Ev) {
    const pre = await handler.prefetchForOuterTx(e);
    return inTx((tx) => handler.handle(e, tx, pre));
  }
  const row = (id: string) => prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
  const drop = (id: string) => prisma.scheduledDrop.findUniqueOrThrow({ where: { id: `d-${id}` } });
  async function lockWaiterSeen(): Promise<boolean> {
    for (let i = 0; i < 60; i += 1) {
      const [r] = await prisma.$queryRaw<Array<{ n: number }>>`SELECT count(*)::int AS n
        FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'`;
      if (r.n > 0) return true;
      await sleep(50);
    }
    return false;
  }
  type Seed = { status: string; sheet?: boolean; activated?: boolean; dropReason?: string };
  async function seed(id: string, pi: string, o: Seed) {
    const [session, secret] = o.sheet ? [pi, `${pi}_secret_l661`] : [`cs_${id}`, null];
    await prisma.clientPurchase.create({
      data: {
        id,
        client_user_id: CLIENT,
        coach_user_id: COACH,
        package_id: PKG,
        amount_cents: 5000,
        stripe_checkout_session_id: session,
        idempotency_key: id,
        stripe_payment_intent_id: pi,
        status: o.status,
        entitlement_active: o.status === 'paid',
        stripe_client_secret: secret,
      },
    });
    if (!o.activated) return;
    const state = { purchase_id: id, entrypoint: 'in_app_hosted', state: 'succeeded' };
    await prisma.purchaseFanout.create({ data: state });
    await prisma.scheduledDrop.create({
      data: {
        id: `d-${id}`,
        client_purchase_id: id,
        content_id: id,
        asset_type: 'workout',
        asset_id: 'a1',
        cadence_kind: 'offset_days',
        cadence_payload: {},
        fire_at: new Date(Date.now() + 86_400_000),
        status: o.dropReason ? 'canceled' : 'pending',
        failure_reason: o.dropReason ?? null,
      },
    });
  }
  async function failedThenDecided(id: string) {
    await seed(id, `pi_${id}`, { status: 'paid', activated: true });
    const decision = { client_purchase_id: id, stripe_refund_id: `re_${id}` };
    await prisma.partialRefundDecision.create({ data: decision });
    stripe.status = 'requires_payment_method';
    await deliver(ev('payment_intent.payment_failed', `pi_${id}`));
    stripe.status = 'succeeded';
  }

  beforeAll(async () => {
    const pool = `${DB_URL}${DB_URL.includes('?') ? '&' : '?'}connection_limit=16`;
    prisma = new PrismaService({ datasources: { db: { url: pool } } });
    await prisma.$connect();
    await resetPublicSchema(prisma);
    await bootstrapTestSchema(prisma);
    for (const id of [CLIENT, COACH]) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name: id },
      });
    }
    await prisma.coachPackage.create({
      data: { id: PKG, coach_id: COACH, name: 'Live package', amount_cents: 5000 },
    });
    fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
    handler = new CheckoutWebhookHandlerService(
      prisma,
      stripe,
      undefined,
      undefined,
      undefined,
      fanout,
    );
    decisions = new PartialRefundDecisionService(prisma, fanout);
  }, 180_000);
  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  it('xmin versions the row (equal updated_at too, not a lock or a rollback): an old decline is retried, a fresh one revokes, a late completion never re-activates, the success recovers once', async () => {
    await seed('v', 'pi_v', { status: 'paid', activated: true });
    const version = async () =>
      (await handler['readPurchaseVersion'](prisma, 'v', false))?.row_version;
    const v0 = await version();
    await inTx((tx) => handler['readPurchaseVersion'](tx, 'v', true));
    const rollback = inTx(async (tx) => {
      await tx.clientPurchase.update({ where: { id: 'v' }, data: { last_error: 'x' } });
      throw new Error('rolled back');
    });
    await expect(rollback).rejects.toThrow('rolled back');
    expect(await version()).toBe(v0);
    const decline = ev('payment_intent.payment_failed', 'pi_v');
    const pre = await handler.prefetchForOuterTx(decline);
    const { updated_at } = await row('v');
    await deliver(ev('payment_intent.succeeded', 'pi_v'));
    await prisma.$executeRaw`UPDATE "ClientPurchase" SET updated_at = ${updated_at} WHERE id = 'v'`;
    expect((await row('v')).updated_at).toEqual(updated_at);
    const stale = await inTx((tx) => handler.handle(decline, tx, pre)).catch((e: unknown) => e);
    expect(stale).toBeInstanceOf(ServiceUnavailableException);
    expect(await row('v')).toMatchObject({ status: 'paid', entitlement_active: true });
    expect(await deliver(decline)).toEqual({ claimed: true, purchase_id: 'v' });
    expect(await drop('v')).toMatchObject({ status: 'canceled' });
    const late = ev('checkout.session.completed', 'cs_v', {
      payment_intent: 'pi_v',
      mode: 'payment',
    });
    expect(await deliver(late)).toMatchObject({ reason: 'already_progressed' });
    stripe.status = 'succeeded';
    const success = ev('payment_intent.succeeded', 'pi_v');
    expect(await deliver(success)).toMatchObject({ claimed: true, reason: 'payment_recovered' });
    expect(await row('v')).toMatchObject({ status: 'paid', entitlement_active: true });
    expect(await drop('v')).toMatchObject({ status: 'pending', failure_reason: null });
    expect(await deliver(success)).toEqual({ claimed: false, reason: 'no_matching_purchase' });
  }, 60_000);

  it('B-661-8: a refund holding the row wins over a success waiting on the lock (P2025 on a missed compare-and-set); two concurrent successes activate once', async () => {
    await seed('r', 'pi_r', { status: 'pending', sheet: true });
    const [held, release] = [deferred(), deferred()];
    const refund = inTx(async (tx) => {
      await tx.clientPurchase.update({ where: { id: 'r' }, data: { status: 'refunded' } });
      held.open();
      await release.opened;
    });
    await held.opened;
    const success = deliver(ev('payment_intent.succeeded', 'pi_r'));
    expect(await lockWaiterSeen()).toBe(true);
    release.open();
    await refund;
    expect(await success).toEqual({ claimed: false, reason: 'no_matching_purchase' });
    const cas = { where: { id: 'r', status: 'pending' }, data: { status: 'paid' } };
    expect(await prisma.clientPurchase.update(cas).catch((e: unknown) => e)).toMatchObject({
      code: 'P2025',
    });
    await seed('t', 'pi_t', { status: 'pending', sheet: true });
    const both = await Promise.all(
      [1, 2].map(() => deliver(ev('payment_intent.succeeded', 'pi_t'))),
    );
    expect(both.filter((r) => r.claimed)).toHaveLength(1);
    expect(await row('t')).toMatchObject({ status: 'paid', stripe_client_secret: null });
    expect(await prisma.purchaseFanout.count({ where: { purchase_id: 't' } })).toBe(1);
  }, 60_000);

  it('C-661-11: the purchase locks block an UPDATE of the row, never an insert that references it', async () => {
    await seed('k', 'pi_k', { status: 'paid' });
    const [held, release] = [deferred(), deferred()];
    const locker = inTx(async (tx) => {
      await handler['lockPurchasesOfPaymentIntent'](tx, 'pi_k');
      await handler['readPurchaseVersion'](tx, 'k', true);
      held.open();
      await release.opened;
    });
    await held.opened;
    const fk = { data: { purchase_id: 'k', entrypoint: 'in_app_hosted', state: 'succeeded' } };
    const insert = prisma.purchaseFanout.create(fk).then(() => 'inserted');
    const outcome = await Promise.race([insert, sleep(3_000).then(() => 'blocked')]);
    const write = { where: { id: 'k' }, data: { last_error: 'w' } };
    const update = prisma.clientPurchase.update(write).then(() => 'updated');
    const updateWaited = await lockWaiterSeen();
    release.open();
    await Promise.all([locker, insert, update]);
    expect({ outcome, updateWaited }).toEqual({ outcome: 'inserted', updateWaited: true });
  }, 60_000);

  it.each(['adopted', 'owner'])(
    'B-661-3: an activated owner and a never-activated adopted purchase share a PaymentIntent (%s inserted first): the owner recovers, the adopted one gains nothing',
    async (first) => {
      const pi = `pi_two_${first}`;
      const [owner, adopted] = [`owner-${first}`, `adopted-${first}`];
      const seedOwner = () =>
        seed(owner, pi, {
          status: 'payment_failed',
          activated: true,
          dropReason: 'canceled:payment_failed',
        });
      if (first === 'owner') await seedOwner();
      await seed(adopted, pi, { status: 'payment_failed' });
      if (first === 'adopted') await seedOwner();
      stripe.status = 'succeeded';
      const result = await deliver(ev('payment_intent.succeeded', pi));
      expect(result).toEqual({ claimed: true, purchase_id: owner, reason: 'payment_recovered' });
      expect(await row(owner)).toMatchObject({ status: 'paid', entitlement_active: true });
      expect(await drop(owner)).toMatchObject({ status: 'pending' });
      expect(await row(adopted)).toMatchObject({
        status: 'payment_failed',
        entitlement_active: false,
      });
      expect(await prisma.purchaseFanout.count({ where: { purchase_id: adopted } })).toBe(0);
    },
    60_000,
  );

  it.each([
    ['unassign_drops', 'canceled'],
    ['keep_drops', 'pending'],
  ] as const)(
    'B-661-9: a coach decision (%s) committed after the failure still decides the drop after the recovery',
    async (decision, expected) => {
      await failedThenDecided(`s-${decision}`);
      await decisions.decide(COACH, `re_s-${decision}`, decision);
      const recovered = await deliver(ev('payment_intent.succeeded', `pi_s-${decision}`));
      expect(recovered).toMatchObject({ reason: 'payment_recovered' });
      expect(await drop(`s-${decision}`)).toMatchObject({ status: expected });
    },
    60_000,
  );

  it.each(['recovery', 'decision'])(
    'B-661-9: "Unassign drops" racing the recovery (%s holds the drop first) leaves the drop canceled',
    async (holder) => {
      const id = `race-${holder}`;
      await failedThenDecided(id);
      const [held, release] = [deferred(), deferred()];
      const success = ev('payment_intent.succeeded', `pi_${id}`);
      const unassign = () => decisions.decide(COACH, `re_${id}`, 'unassign_drops');
      let first: Promise<unknown>;
      if (holder === 'recovery') {
        const pre = await handler.prefetchForOuterTx(success);
        first = inTx(async (tx) => {
          await handler.handle(success, tx, pre);
          held.open();
          await release.opened;
        });
      } else {
        const cancel = fanout.cancelPendingForPurchase.bind(fanout);
        jest.spyOn(fanout, 'cancelPendingForPurchase').mockImplementationOnce(async (...args) => {
          const count = await cancel(...args);
          held.open();
          await release.opened;
          return count;
        });
        first = unassign();
      }
      await held.opened;
      const second = holder === 'recovery' ? unassign() : deliver(success);
      const waited = await lockWaiterSeen();
      release.open();
      await Promise.all([first, second]);
      expect(await drop(id)).toMatchObject({ failure_reason: 'canceled:partial_refund_decision' });
      expect(waited).toBe(true);
    },
    60_000,
  );

  // B-661-3 round 7 (Sol, AUD-SOL-661R6B-117): the activated owner of a PaymentIntent is
  // selected by the query itself, so no number of never-activated purchases that declines
  // adopted onto the same PaymentIntent can push it out of the read. The adopted purchases
  // are real native reservations (CheckoutService, provider replies held) adopted by real
  // decline deliveries in concurrent, held transactions; unordered reads use legalOrder.
  describe('B-661-3 round 7: the owner query is complete at any number of adopted purchases', () => {
    let ordered: CheckoutWebhookHandlerService;
    let checkout: CheckoutService;
    let replies = deferred();
    let reached = deferred();
    const splits = { onChargeSucceeded: jest.fn() };
    // PACKAGE-PAY-GUARD-BE: this case builds many in-flight starts of one client and package on
    // purpose. The start guard runs on each, on this database, and holds each later one (an earlier
    // start may still charge); the case sets that hold aside to reach the webhook's owner query.
    const guard = startGuard.refuseWhileAttemptUnclear;
    const holds: unknown[] = [];
    const deliverOrdered = async (e: Ev) => {
      const pre = await ordered.prefetchForOuterTx(e);
      return inTx((tx) => ordered.handle(e, legalOrder(tx), pre));
    };
    beforeAll(async () => {
      await prisma.coachPackage.update({ where: { id: PKG }, data: { published_at: new Date() } });
      await prisma.user.update({ where: { id: CLIENT }, data: { coach_id: COACH } });
      await prisma.connectAccount.create({
        data: {
          coach_user_id: COACH,
          stripe_account_id: 'acct_l661',
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
        },
      });
      await prisma.connectCustomer.create({
        data: { client_user_id: CLIENT, stripe_customer_id: 'cus_l661' },
      });
      jest.spyOn(stripe, 'createEphemeralKey').mockResolvedValue({ secret: 'ek_l661_secret' });
      jest.spyOn(stripe, 'createPaymentIntent').mockImplementation(async ({ idempotencyKey }) => {
        reached.open();
        await replies.opened;
        const own = `pi_own_${idempotencyKey.slice(-6)}`;
        return { id: own, client_secret: `${own}_secret_l661` };
      });
      jest.spyOn(startGuard, 'refuseWhileAttemptUnclear').mockImplementation(async (...args) => {
        try {
          return await guard(...args);
        } catch (e) {
          holds.push(e);
          return new Map();
        }
      });
      ordered = new CheckoutWebhookHandlerService(
        legalOrder(prisma),
        stripe,
        wire(splits),
        undefined,
        undefined,
        fanout,
      );
      type Deps = ConstructorParameters<typeof CheckoutService>;
      checkout = new CheckoutService(
        prisma,
        stripe,
        wire<Deps[2]>({
          getById: (id: string) => prisma.coachPackage.findUnique({ where: { id } }),
        }),
        wire<Deps[3]>({ ready: true, reason: null }),
        wire<Deps[4]>({
          planFor: async () => ({ application_fee_cents: 100, head_coach_split_cents: 0 }),
        }),
        wire<Deps[5]>({ evaluate: async () => ({ ok: true }) }),
      );
    });
    afterAll(() => jest.restoreAllMocks());

    it.each([9, 10, 12])(
      'the activated owner recovers behind %i never-activated purchases adopted onto its PaymentIntent; they gain nothing and nothing runs twice',
      async (count) => {
        const [pi, owner] = [`pi_list_${count}`, `owner-list-${count}`];
        // PAY-ONCE-BE: earlier cases of this file paid this same package for this same client, seconds
        // ago. Here those are old sales: the starts below all come before this owner is recorded.
        await prisma.purchaseFanout.updateMany({
          where: { purchase: { client_user_id: CLIENT, package_id: PKG } },
          data: { created_at: new Date(Date.now() - 2 * 3_600_000) },
        });
        await prisma.clientPurchase.create({
          data: {
            id: owner,
            client_user_id: CLIENT,
            coach_user_id: COACH,
            package_id: PKG,
            amount_cents: 5000,
            stripe_checkout_session_id: `cs_${owner}`,
            idempotency_key: owner,
            created_at: new Date(Date.now() - 60_000),
          },
        });
        [replies, reached] = [deferred(), deferred()];
        const release = deferred();
        const [adoptions, creations, adopted]: [Promise<void>[], Promise<unknown>[], string[]] = [
          [],
          [],
          [],
        ];
        try {
          for (let i = 0; i < count; i += 1) {
            await sleep(5); // distinct created_at: each decline adopts the newest reservation
            reached = deferred();
            const key = `00000000-0000-4000-8000-${String(count * 100 + i).padStart(12, '0')}`;
            const creation = checkout.createPaymentIntentForClient(CLIENT, {
              package_id: PKG,
              idempotency_key: key,
            });
            creations.push(creation);
            await Promise.race([reached.opened, creation]);
            const reserved = await prisma.clientPurchase.findUniqueOrThrow({
              where: { idempotency_key: `pi-${CLIENT}-${key}` },
            });
            expect(reserved).toMatchObject({ status: 'pending', stripe_payment_intent_id: null });
            adopted.push(reserved.id);
            const held = deferred();
            const decline = ev('payment_intent.payment_failed', pi, {
              metadata: { tgp_package_id: PKG, tgp_client_user_id: CLIENT },
            });
            const pre = await ordered.prefetchForOuterTx(decline);
            const adoption = inTx(async (tx) => {
              expect(await ordered.handle(decline, legalOrder(tx), pre)).toEqual({
                claimed: true,
                purchase_id: reserved.id,
              });
              held.open();
              await release.opened;
            });
            adoptions.push(adoption);
            await Promise.race([held.opened, adoption]);
          }
          // PACKAGE-PAY-GUARD-BE: every start after the first was held (503 PAYMENT_IN_PROGRESS).
          const guarded = holds.splice(0);
          expect(guarded.length).toBeGreaterThanOrEqual(count - 1);
          for (const e of guarded) expect(e).toBeInstanceOf(ServiceUnavailableException);
          release.open();
          await Promise.all(adoptions);
          const completed = ev('checkout.session.completed', `cs_${owner}`, {
            payment_intent: pi,
            mode: 'payment',
          });
          expect(await deliverOrdered(completed)).toMatchObject({
            claimed: true,
            purchase_id: owner,
            deferredSplit: expect.anything(),
          });
          await prisma.scheduledDrop.create({
            data: {
              id: `d-${owner}`,
              client_purchase_id: owner,
              content_id: owner,
              asset_type: 'workout',
              asset_id: 'a1',
              cadence_kind: 'offset_days',
              cadence_payload: {},
              fire_at: new Date(Date.now() + 86_400_000),
            },
          });
          stripe.status = 'requires_payment_method';
          expect(await deliverOrdered(ev('payment_intent.payment_failed', pi))).toEqual({
            claimed: true,
            purchase_id: owner,
          });
          expect(await drop(owner)).toMatchObject({
            status: 'canceled',
            failure_reason: 'canceled:payment_failed',
          });
          // The boundary: count + 1 failed purchases share the PaymentIntent and exactly one was
          // activated; an unfiltered ten-row read newest first misses the owner from ten on.
          const failed = { stripe_payment_intent_id: pi, status: 'payment_failed' };
          expect(await prisma.clientPurchase.count({ where: failed })).toBe(count + 1);
          expect(
            await prisma.purchaseFanout.count({
              where: { purchase: { stripe_payment_intent_id: pi } },
            }),
          ).toBe(1);
          const unfiltered = await legalOrder(prisma).clientPurchase.findMany({
            where: failed,
            take: 10,
          });
          expect(unfiltered.some((p) => p.id === owner)).toBe(count < 10);

          stripe.status = 'succeeded';
          const success = ev('payment_intent.succeeded', pi);
          expect(await deliverOrdered(success)).toEqual({
            claimed: true,
            purchase_id: owner,
            reason: 'payment_recovered',
          });
          expect(await row(owner)).toMatchObject({
            status: 'paid',
            entitlement_active: true,
            last_error: null,
          });
          expect(await drop(owner)).toMatchObject({ status: 'pending', failure_reason: null });
          const others = await prisma.clientPurchase.findMany({ where: { id: { in: adopted } } });
          expect(others.map((p) => [p.status, p.entitlement_active])).toEqual(
            adopted.map(() => ['payment_failed', false]),
          );
          expect(
            await prisma.purchaseFanout.count({
              where: { purchase_id: { in: [owner, ...adopted] } },
            }),
          ).toBe(1);
        } finally {
          release.open();
          replies.open();
          await Promise.allSettled([...adoptions, ...creations]);
        }
        // The native replies land afterwards: each adopted purchase takes its own PaymentIntent,
        // stays unentitled, and a redelivered success finds nothing left to do.
        const settled = await prisma.clientPurchase.findMany({ where: { id: { in: adopted } } });
        expect(
          settled.every(
            (p) => p.stripe_payment_intent_id?.startsWith('pi_own_') && !p.entitlement_active,
          ),
        ).toBe(true);
        const again = await deliverOrdered(ev('payment_intent.succeeded', pi));
        expect(again).toEqual({ claimed: false, reason: 'no_matching_purchase' });
        expect(await row(owner)).toMatchObject({ status: 'paid', entitlement_active: true });
        expect(await prisma.purchaseFanout.count({ where: { purchase_id: owner } })).toBe(1);
      },
      90_000,
    );
  });
});

class SubscriptionStripeStub extends StripeConnectApiService {
  sub: StripeSubscriptionCheckoutObject = { id: 'sub_unused', status: 'active' };
  retrieveSubscription = jest.fn(async () => this.sub);
  retrieveSubscriptionForCheckout = jest.fn(async () => this.sub);
}

liveDescribe('#661 credentials at rest on real PostgreSQL (B-661-14 / B-661-15, C-661-2)', () => {
  let prisma: PrismaService;
  let handler: CheckoutWebhookHandlerService;
  const stripe = new SubscriptionStripeStub();
  const [CL, CO, RPKG] = ['r2-client', 'r2-coach', 'r2-pkg'];
  const EK = 'ek_test_r2_canary';
  async function deliver(e: Ev) {
    const pre = await handler.prefetchForOuterTx(e);
    return prisma.$transaction((tx) => handler.handle(e, tx, pre), { timeout: 30_000 });
  }
  const row = (id: string) => prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
  const fanouts = (id: string) => prisma.purchaseFanout.count({ where: { purchase_id: id } });
  type Over = Partial<Prisma.ClientPurchaseUncheckedCreateInput>;
  const seed = (id: string, o: Over = {}) =>
    prisma.clientPurchase.create({
      data: {
        id,
        client_user_id: CL,
        coach_user_id: CO,
        package_id: RPKG,
        amount_cents: 4900,
        billing_type: 'recurring',
        idempotency_key: id,
        stripe_checkout_session_id: `sub_${id}`,
        stripe_subscription_id: `sub_${id}`,
        stripe_customer_id: 'cus_r2',
        stripe_client_secret: `pi_${id}_secret_canary`,
        stripe_ephemeral_key: EK,
        ...o,
      },
    });
  const snapshot = (id: string, over: Partial<StripeSubscriptionCheckoutObject> = {}) => ({
    id: `sub_${id}`,
    status: 'active',
    customer: 'cus_r2',
    default_payment_method: 'pm_saved',
    cancel_at_period_end: false,
    current_period_end: Math.floor(Date.now() / 1000) + 86_400,
    ...over,
  });
  const grantEvent = (type: string, id: string, amount: number) =>
    type === 'invoice.paid'
      ? ev(type, `in_${id}_${seq}`, {
          subscription: `sub_${id}`,
          amount_paid: amount,
          currency: 'usd',
        })
      : ev(type, `sub_${id}`, { ...stripe.sub });

  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    await prisma.$connect();
    await resetPublicSchema(prisma);
    await bootstrapTestSchema(prisma);
    for (const id of [CL, CO]) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name: id },
      });
    }
    await prisma.coachPackage.create({
      data: {
        id: RPKG,
        coach_id: CO,
        name: 'Live plan',
        amount_cents: 4900,
        billing_type: 'recurring',
      },
    });
    const fanout = new PurchaseFanoutService(undefined, undefined, undefined, prisma);
    handler = new CheckoutWebhookHandlerService(
      prisma,
      stripe,
      undefined,
      undefined,
      undefined,
      fanout,
    );
  }, 180_000);
  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  it.each(['invoice.paid', 'customer.subscription.updated'])(
    '(failed before) %s pays the first invoice: active, entitled, one fanout, both credentials erased in the grant',
    async (type) => {
      const id = `paid-${type.replaceAll('.', '-')}`;
      await seed(id, { stripe_payment_intent_id: `pi_${id}` });
      stripe.sub = snapshot(id);
      expect((await deliver(grantEvent(type, id, 4900))).claimed).toBe(true);
      expect(await row(id)).toMatchObject({
        status: 'active',
        entitlement_active: true,
        stripe_client_secret: null,
        stripe_ephemeral_key: null,
      });
      expect(await fanouts(id)).toBe(1);
    },
  );

  it.each(['invoice.paid', 'customer.subscription.updated'])(
    '(failed before) %s starts a trial whose own card was saved: trialing, trial used, SetupIntent credentials erased',
    async (type) => {
      const id = `trial-${type.replaceAll('.', '-')}`;
      await seed(id, { trial_days: 7, stripe_client_secret: `seti_${id}_secret_canary` });
      stripe.sub = snapshot(id, { status: 'trialing', trial_start: Math.floor(Date.now() / 1000) });
      expect((await deliver(grantEvent(type, id, 0))).claimed).toBe(true);
      const after = await row(id);
      expect(after).toMatchObject({
        status: 'trialing',
        entitlement_active: true,
        stripe_client_secret: null,
        stripe_ephemeral_key: null,
      });
      expect(after.trial_started_at).toBeInstanceOf(Date);
      expect(await fanouts(id)).toBe(1);
    },
  );

  it.each(['invoice.paid', 'customer.subscription.updated'])(
    '%s keeps the payable SetupIntent of a trial whose card is not saved (no default; default with the create-time end)',
    async (type) => {
      const id = `unsaved-${type.replaceAll('.', '-')}`;
      const secret = `seti_${id}_secret_canary`;
      await seed(id, { trial_days: 7, stripe_client_secret: secret });
      for (const card of [null, 'pm_unconfirmed']) {
        stripe.sub = snapshot(id, {
          status: 'trialing',
          default_payment_method: card,
          cancel_at_period_end: true,
          trial_start: Math.floor(Date.now() / 1000),
        });
        await deliver(grantEvent(type, id, 0));
        expect(await row(id)).toMatchObject({
          status: 'trialing',
          entitlement_active: false,
          trial_started_at: null,
          stripe_client_secret: secret,
          stripe_ephemeral_key: EK,
        });
        expect(await fanouts(id)).toBe(0);
      }
    },
  );

  it('C-661-2 backfill: dry run writes nothing; --apply erases every spent credential in batches, keeps every payable attempt, is idempotent', async () => {
    await prisma.$executeRaw`TRUNCATE "ClientPurchase" CASCADE`;
    const started = new Date(Date.now() - 86_400_000);
    const oneTime = (status: string, entitled = false): Over => ({
      billing_type: 'one_time',
      stripe_subscription_id: null,
      status,
      entitlement_active: entitled,
    });
    const plan = (status: string, entitled: boolean, trial?: Date): Over => ({
      status,
      entitlement_active: entitled,
      trial_started_at: trial ?? null,
    });
    const spent: Record<string, Over> = {
      'ot-paid': oneTime('paid', true),
      'ot-refunded': oneTime('refunded'),
      'ot-expired': oneTime('expired'),
      'ot-disputed': oneTime('disputed', true),
      'ot-key-only': { ...oneTime('canceled'), stripe_client_secret: null },
      'sub-active': plan('active', true),
      'sub-trial-granted': plan('trialing', true, started),
      'sub-past-due': plan('past_due', true),
      'sub-locked-out': plan('past_due', false),
      'sub-trial-revoked': plan('trialing', false, started),
      'sub-canceled': plan('canceled', false),
      'sub-incomplete-expired': plan('incomplete_expired', false),
      'sub-disputed': plan('disputed', false),
    };
    const payable: Record<string, Over> = {
      'ot-pending': oneTime('pending'),
      'ot-failed': oneTime('payment_failed'),
      'sub-pending': plan('pending', false),
      'sub-incomplete': plan('incomplete', false),
      'sub-first-declined': plan('payment_failed', false),
      'sub-trial-unsaved': plan('trialing', false),
    };
    for (const [id, o] of Object.entries({ ...spent, ...payable })) await seed(id, o);
    await seed('none-paid', {
      ...oneTime('paid', true),
      stripe_client_secret: null,
      stripe_ephemeral_key: null,
    });
    const before = await prisma.clientPurchase.findMany({ orderBy: { id: 'asc' } });

    expect(await clearSpentPaymentCredentials(prisma, { apply: false })).toEqual({
      matched: 13,
      cleared: 0,
      applied: false,
    });
    expect(await prisma.clientPurchase.findMany({ orderBy: { id: 'asc' } })).toEqual(before);

    expect(await clearSpentPaymentCredentials(prisma, { apply: true, batchSize: 4 })).toEqual({
      matched: 13,
      cleared: 13,
      applied: true,
    });
    const after = new Map((await prisma.clientPurchase.findMany()).map((p) => [p.id, p]));
    for (const old of before) {
      const now = after.get(old.id);
      const keep = old.id in payable || old.id === 'none-paid';
      expect([old.id, now?.stripe_client_secret, now?.stripe_ephemeral_key]).toEqual(
        keep ? [old.id, old.stripe_client_secret, old.stripe_ephemeral_key] : [old.id, null, null],
      );
      expect(now).toMatchObject({
        status: old.status,
        entitlement_active: old.entitlement_active,
        trial_started_at: old.trial_started_at,
        stripe_subscription_id: old.stripe_subscription_id,
      });
    }
    expect(await clearSpentPaymentCredentials(prisma, { apply: true })).toEqual({
      matched: 0,
      cleared: 0,
      applied: true,
    });
  });

  // btest LS-1310-2 (AUDIT LS round 2 on b#1310, PACKAGE-PAY-GUARD-BE). Red at 133278ab.
  // The fix round's B2 where puts `{ package_id: { not: scope.exceptPackageId } }` inside an OR.
  // Prisma drops a filter whose only operator is undefined, and in an OR it drops that branch
  // instead of matching every row. So on PostgreSQL a scope without exceptPackageId (payment-intent,
  // and every same-key replay) reads only one-time (`pi-`) attempts, never a subscription attempt.
  // The in-memory fake (test/support/b-recur-fakes.ts) matches every row there, so the jest
  // cases stay green. Real CheckoutService and SubscriptionCheckoutService on this database;
  // only Stripe is a double.
  describe('LS-1310-2: on PostgreSQL a subscription attempt that may still charge holds the other routes', () => {
    const [C2, K2] = ['ls1310r2-client', 'ls1310r2-coach'];
    const [ONCE_A, SUB_A, SUB_B] = ['ls1310r2-once-a', 'ls1310r2-sub-a', 'ls1310r2-sub-b'];
    const KEY_A = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
    const KEY_B = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
    const stub = new StripeStub();
    // The first payment of each subscription, by subscription id.
    const firstPayment: Record<string, string> = {};
    let checkout: CheckoutService;
    let subscriptions: SubscriptionCheckoutService;
    let createPaymentIntent: jest.SpyInstance;
    const code = (p: Promise<unknown>) =>
      p.then(
        () => 'started',
        (e: unknown) => {
          const body = (e as { getResponse?: () => unknown }).getResponse?.();
          return (body as { error?: string } | undefined)?.error ?? String(e);
        },
      );
    // Subscription B, another package of the same coach, started with its own key.
    const subscriptionB = (created_at = new Date()) =>
      prisma.clientPurchase.create({
        data: {
          id: 'ls1310r2-b',
          client_user_id: C2,
          coach_user_id: K2,
          package_id: SUB_B,
          amount_cents: 7900,
          billing_type: 'recurring',
          stripe_checkout_session_id: 'sub_ls1310r2_b',
          stripe_subscription_id: 'sub_ls1310r2_b',
          stripe_customer_id: 'cus_ls1310r2',
          stripe_client_secret: 'pi_ls1310r2_b_secret_x',
          status: 'incomplete',
          idempotency_key: `sub-${C2}-${KEY_B}`,
          created_at,
        },
      });

    beforeAll(async () => {
      for (const id of [C2, K2]) {
        await prisma.user.create({
          data: { id, supabase_id: id, email: `${id}@example.test`, name: id },
        });
      }
      await prisma.user.update({ where: { id: C2 }, data: { coach_id: K2 } });
      const published = new Date();
      await prisma.coachPackage.create({
        data: {
          id: ONCE_A,
          coach_id: K2,
          name: 'Once A',
          amount_cents: 9900,
          published_at: published,
        },
      });
      for (const [id, amount_cents] of [
        [SUB_A, 4900],
        [SUB_B, 7900],
      ] as const) {
        await prisma.coachPackage.create({
          data: {
            id,
            coach_id: K2,
            name: id,
            amount_cents,
            billing_type: 'recurring',
            interval: 'month',
            published_at: published,
          },
        });
      }
      await prisma.connectAccount.create({
        data: {
          coach_user_id: K2,
          stripe_account_id: 'acct_ls1310r2',
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
        },
      });
      await prisma.connectCustomer.create({
        data: { client_user_id: C2, stripe_customer_id: 'cus_ls1310r2' },
      });
      jest.spyOn(stub, 'createEphemeralKey').mockResolvedValue({ secret: 'ek_ls1310r2_secret' });
      createPaymentIntent = jest
        .spyOn(stub, 'createPaymentIntent')
        .mockResolvedValue({ id: 'pi_ls1310r2_new', client_secret: 'pi_ls1310r2_new_secret_x' });
      jest.spyOn(stub, 'retrieveSubscriptionForCheckout').mockImplementation(
        async (id: string) =>
          ({
            id,
            status: 'incomplete',
            latest_invoice: {
              id: `in_${id}`,
              status: 'open',
              payment_intent: { id: `pi_${id}`, status: firstPayment[id] },
            },
          }) as unknown as StripeSubscriptionCheckoutObject,
      );
      type Deps = ConstructorParameters<typeof CheckoutService>;
      const packages = {
        getById: (id: string) => prisma.coachPackage.findUnique({ where: { id } }),
      };
      const ready = { ready: true, reason: null };
      const fees = {
        planFor: async () => ({ application_fee_cents: 100, head_coach_split_cents: 0 }),
      };
      checkout = new CheckoutService(
        prisma,
        stub,
        wire<Deps[2]>(packages),
        wire<Deps[3]>(ready),
        wire<Deps[4]>(fees),
        wire<Deps[5]>({ evaluate: async () => ({ ok: true }) }),
      );
      // As the app wires it: this hands payment-intent its read of a subscription attempt.
      subscriptions = new SubscriptionCheckoutService(
        prisma,
        stub,
        wire<Deps[2]>(packages),
        wire<Deps[3]>(ready),
        wire<Deps[4]>(fees),
        checkout,
      );
    });
    beforeEach(async () => {
      await prisma.clientPurchase.deleteMany({ where: { client_user_id: C2 } });
      createPaymentIntent.mockClear();
    });
    afterAll(() => jest.restoreAllMocks());

    it('payment-intent: one-time A with a new key is held while subscription B may still charge (processing), and starts once B cannot', async () => {
      await subscriptionB();
      firstPayment.sub_ls1310r2_b = 'processing';
      const start = () =>
        checkout.createPaymentIntentForClient(C2, { package_id: ONCE_A, idempotency_key: KEY_A });
      expect(await code(start())).toBe('PAYMENT_IN_PROGRESS');
      expect(createPaymentIntent).not.toHaveBeenCalled();
      // Once B cannot charge, A starts as today.
      firstPayment.sub_ls1310r2_b = 'requires_payment_method';
      expect(await code(start())).toBe('started');
      expect(createPaymentIntent).toHaveBeenCalledTimes(1);
    });

    it('subscription-intent: renewing A replayed with its kept key is held while subscription B may still charge, and replays once B cannot', async () => {
      await prisma.clientPurchase.create({
        data: {
          id: 'ls1310r2-a',
          client_user_id: C2,
          coach_user_id: K2,
          package_id: SUB_A,
          amount_cents: 4900,
          billing_type: 'recurring',
          stripe_checkout_session_id: 'sub_ls1310r2_a',
          stripe_subscription_id: 'sub_ls1310r2_a',
          stripe_customer_id: 'cus_ls1310r2',
          stripe_client_secret: 'pi_ls1310r2_a_secret_x',
          stripe_ephemeral_key: 'ek_ls1310r2_a',
          status: 'incomplete',
          idempotency_key: `sub-${C2}-${KEY_A}`,
          created_at: new Date(Date.now() - 60_000),
        },
      });
      firstPayment.sub_ls1310r2_a = 'requires_payment_method';
      await subscriptionB();
      firstPayment.sub_ls1310r2_b = 'processing';
      const replay = () =>
        subscriptions.createSubscriptionIntent(C2, { package_id: SUB_A, idempotency_key: KEY_A });
      expect(await code(replay())).toBe('PAYMENT_IN_PROGRESS');
      // Once B cannot charge, A's kept key gets its own payment back, as today.
      firstPayment.sub_ls1310r2_b = 'requires_payment_method';
      await expect(replay()).resolves.toMatchObject({
        client_secret: 'pi_ls1310r2_a_secret_x',
        reused: true,
      });
    });
  });

  // btest LO-1310-2 (AUDIT LO round 2 on b#1310). Red at 133278ab. Moved here in fix round 2 from
  // test/btest-lo-1310r2.live.spec.ts, which mwb-3-live-tests did not run; this file's database,
  // schema and connection replace that file's own.
  // The guard's read where (unclear-attempt-guard.ts:93-98) has `package_id: { not: undefined }`
  // inside an OR when no package is left out (payment-intent, and every same-key replay). Prisma
  // leaves the undefined filter out and drops that OR member, so the OR Prisma sends is only
  // `idempotency_key LIKE 'pi-<client>-%'`: a renewing attempt is never read on those paths.
  describe('LO-1310-2 B1 on PostgreSQL — with no package left out, the guard reads a renewing attempt', () => {
    const [CLIENT, COACH, ONCE_A, SUB_B] = ['lo2-client', 'lo2-coach', 'lo2-once-a', 'lo2-sub-b'];
    const KEY_A = '00000000-0000-4000-8000-00000000000a';
    const KEY_A2 = '00000000-0000-4000-8000-0000000000a2';

    class StripeStub extends StripeConnectApiService {
      createPaymentIntent = jest.fn(async () => ({
        id: 'pi_new',
        client_secret: 'pi_new_secret_x',
      }));
      createEphemeralKey = jest.fn(async () => ({ secret: 'ek_new_secret_x' }));
      // One-time A's own PaymentIntent: its sheet was closed, so it cannot charge.
      retrievePaymentIntent = jest.fn(async (id: string) => ({
        id,
        status: 'requires_payment_method',
      }));
    }

    let checkout: CheckoutService;
    const stripe = new StripeStub();
    beforeAll(async () => {
      await prisma.user.create({
        data: { id: COACH, supabase_id: COACH, email: `${COACH}@example.test`, name: COACH },
      });
      await prisma.user.create({
        data: {
          id: CLIENT,
          supabase_id: CLIENT,
          email: `${CLIENT}@example.test`,
          name: CLIENT,
          coach_id: COACH,
        },
      });
      const published_at = new Date('2026-09-01');
      await prisma.coachPackage.create({
        data: { id: ONCE_A, coach_id: COACH, name: 'One-time A', amount_cents: 9900, published_at },
      });
      await prisma.coachPackage.create({
        data: {
          id: SUB_B,
          coach_id: COACH,
          name: 'Renewing B',
          amount_cents: 7900,
          billing_type: 'recurring',
          interval: 'month',
          published_at,
        },
      });
      await prisma.connectAccount.create({
        data: {
          coach_user_id: COACH,
          stripe_account_id: 'acct_lo2',
          charges_enabled: true,
          payouts_enabled: true,
          details_submitted: true,
        },
      });
      await prisma.connectCustomer.create({
        data: { client_user_id: CLIENT, stripe_customer_id: 'cus_lo2' },
      });
      // Renewing B: its subscription is bound, and its first payment's card result is unclear.
      await prisma.clientPurchase.create({
        data: {
          id: 'lo2-row-sub-b',
          client_user_id: CLIENT,
          coach_user_id: COACH,
          package_id: SUB_B,
          amount_cents: 7900,
          billing_type: 'recurring',
          stripe_checkout_session_id: 'sub_lo2_b',
          stripe_subscription_id: 'sub_lo2_b',
          stripe_customer_id: 'cus_lo2',
          idempotency_key: `sub-${CLIENT}-${'b'.repeat(8)}`,
          status: 'incomplete',
        },
      });
      type Deps = ConstructorParameters<typeof CheckoutService>;
      checkout = new CheckoutService(
        prisma,
        stripe,
        wire<Deps[2]>({
          getById: (id: string) => prisma.coachPackage.findUnique({ where: { id } }),
        }),
        wire<Deps[3]>({ ready: true, reason: null }),
        wire<Deps[4]>({
          planFor: async () => ({ application_fee_cents: 100, head_coach_split_cents: 0 }),
        }),
        wire<Deps[5]>({ evaluate: async () => ({ ok: true }) }),
      );
      // SubscriptionCheckoutService's readCheckoutState for B, as the app wires it: 'processing'.
      checkout.useSubscriptionRead(async () => 'processing');
    });

    it('one-time A with a new key while renewing B may still charge: 503 PAYMENT_IN_PROGRESS, no PaymentIntent (held at 9da844ad)', async () => {
      const start = checkout.createPaymentIntentForClient(CLIENT, {
        package_id: ONCE_A,
        idempotency_key: KEY_A2,
      });
      await expect(start).rejects.toBeInstanceOf(ServiceUnavailableException);
      expect(stripe.createPaymentIntent).not.toHaveBeenCalled();
    });

    it("one-time A's kept key (LS-1310-1 B1) while renewing B may still charge: 503, A's sheet is not handed back", async () => {
      await prisma.clientPurchase.create({
        data: {
          id: 'lo2-row-once-a',
          client_user_id: CLIENT,
          coach_user_id: COACH,
          package_id: ONCE_A,
          amount_cents: 9900,
          stripe_checkout_session_id: 'pi_lo2_a',
          stripe_payment_intent_id: 'pi_lo2_a',
          stripe_customer_id: 'cus_lo2',
          stripe_client_secret: 'pi_lo2_a_secret_x',
          stripe_ephemeral_key: 'ek_lo2_a_secret_x',
          idempotency_key: `pi-${CLIENT}-${KEY_A}`,
          status: 'pending',
        },
      });
      const replay = checkout.createPaymentIntentForClient(CLIENT, {
        package_id: ONCE_A,
        idempotency_key: KEY_A,
      });
      await expect(replay).rejects.toBeInstanceOf(ServiceUnavailableException);
    });

    it("a renewing replay's read (its own key left out, no package left out) holds while renewing B may still charge", async () => {
      const read = startGuard.refuseWhileAttemptUnclear(
        prisma,
        {
          paymentIntent: async (id) => ({ id, status: 'requires_payment_method' }),
          subscription: async () => 'processing',
        },
        { clientId: CLIENT, coachId: COACH, exceptKey: `sub-${CLIENT}-${'a'.repeat(8)}` },
      );
      await expect(read).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  });

  // PACKAGE-PAY-GUARD-BE fix round 2 (LS-1310-2 C1, LO-1310-2 C1): every guard spec runs on the
  // in-memory fake in test/support/b-recur-fakes.ts, so the fake must read a where as Prisma 6.19.3
  // reads it on PostgreSQL. Each where below runs on this database and through the fake's
  // matchWhere over the same rows: the two must agree, and the database's answer is pinned.
  describe('fix round 2: the test fake reads a where as Prisma does', () => {
    const [C3, K3, P1, P2] = ['fake-pin-client', 'fake-pin-coach', 'fake-pin-p1', 'fake-pin-p2'];
    const [ONCE, SUB_P1, SUB_P2] = ['fake-pin-once', 'fake-pin-sub-p1', 'fake-pin-sub-p2'];
    const ALL = [ONCE, SUB_P1, SUB_P2];
    const ONE_TIME = { idempotency_key: { startsWith: `pi-${C3}-` } };
    const UNSET = { package_id: { not: undefined } };
    let rows: Array<Record<string, unknown> & { id: string }> = [];
    const ids = (list: Array<{ id: unknown }>) => list.map((r) => String(r.id)).sort();
    const attempt = (id: string, package_id: string, key: string) =>
      prisma.clientPurchase.create({
        data: {
          id,
          client_user_id: C3,
          coach_user_id: K3,
          package_id,
          amount_cents: 4900,
          billing_type: key.startsWith('sub-') ? 'recurring' : 'one_time',
          stripe_checkout_session_id: `cs_${id}`,
          stripe_payment_intent_id: key.startsWith('pi-') ? `pi_${id}` : null,
          stripe_subscription_id: key.startsWith('sub-') ? `sub_${id}` : null,
          idempotency_key: key,
          status: 'pending',
        },
      });
    beforeAll(async () => {
      for (const id of [C3, K3]) {
        await prisma.user.create({
          data: { id, supabase_id: id, email: `${id}@example.test`, name: id },
        });
      }
      for (const id of [P1, P2]) {
        await prisma.coachPackage.create({
          data: { id, coach_id: K3, name: id, amount_cents: 4900 },
        });
      }
      await attempt(ONCE, P1, `pi-${C3}-a`);
      await attempt(SUB_P1, P1, `sub-${C3}-b`);
      await attempt(SUB_P2, P2, `sub-${C3}-c`);
      rows = await prisma.clientPurchase.findMany();
    });

    it.each<[string, Prisma.ClientPurchaseWhereInput, string[]]>([
      [
        'an OR member whose only filter is undefined drops out (the B)',
        { OR: [UNSET, ONE_TIME] },
        [ONCE],
      ],
      ['an OR left with no member matches nothing at the top', { OR: [UNSET] }, []],
      ['inside AND, an OR left with no member filters nothing', { AND: [{ OR: [UNSET] }] }, ALL],
      ['an AND member whose only filter is undefined filters nothing', { AND: [UNSET] }, ALL],
      [
        'a NOT member whose only filter is undefined drops out',
        { NOT: [UNSET, ONE_TIME] },
        [SUB_P1, SUB_P2],
      ],
      [
        'an undefined value filters nothing',
        { package_id: undefined, idempotency_key: { not: undefined } },
        ALL,
      ],
      [
        'beside an undefined operator, the other operators hold',
        { package_id: { not: undefined, in: [P2] } },
        [SUB_P2],
      ],
      [
        'a nested not of undefined drops out',
        { OR: [{ package_id: { not: { not: undefined } } }, ONE_TIME] },
        [ONCE],
      ],
      [
        'no package left out (the fix): not "" keeps every row',
        { OR: [{ package_id: { not: '' } }, ONE_TIME] },
        ALL,
      ],
      [
        'package P1 left out (the fix): only its subscription attempt is left out',
        { OR: [{ package_id: { not: P1 } }, ONE_TIME] },
        [ONCE, SUB_P2],
      ],
    ])('%s', async (_case, where, read) => {
      const whole: Prisma.ClientPurchaseWhereInput = { client_user_id: C3, ...where };
      const onDb = await prisma.clientPurchase.findMany({ where: whole, select: { id: true } });
      expect(ids(rows.filter((row) => matchWhere(row, whole)))).toEqual(ids(onDb));
      expect(ids(onDb)).toEqual(read);
    });

    it.each<
      [string, Pick<startGuard.UnclearAttemptScope, 'exceptKey' | 'exceptPackageId'>, string[]]
    >([
      ['payment-intent: its own key left out', { exceptKey: `pi-${C3}-new` }, ALL],
      ['a same-key replay: its own key left out', { exceptKey: `sub-${C3}-b` }, [ONCE, SUB_P2]],
      ['subscription-intent: package P1 left out', { exceptPackageId: P1 }, [ONCE, SUB_P2]],
    ])(
      "the guard's own read, %s: the fake reads what the database reads",
      async (_case, left, read) => {
        const wheres: Prisma.ClientPurchaseWhereInput[] = [];
        const db = {
          clientPurchase: {
            findMany: (args: Prisma.ClientPurchaseFindManyArgs) => {
              wheres.push(args.where ?? {});
              return prisma.clientPurchase.findMany(args);
            },
          },
        };
        const cleared = await startGuard.refuseWhileAttemptUnclear(
          wire<Parameters<typeof startGuard.refuseWhileAttemptUnclear>[0]>(db),
          {
            paymentIntent: async (id) => ({ id, status: 'canceled' }),
            subscription: async () => 'ended',
          },
          { clientId: C3, coachId: K3, ...left },
        );
        expect(wheres).toHaveLength(1);
        const inFake = rows.filter((row) => matchWhere(row, wheres[0]));
        expect(ids([...cleared.keys()].map((id) => ({ id })))).toEqual(ids(inFake));
        expect(ids([...cleared.keys()].map((id) => ({ id })))).toEqual(read);
      },
    );

    it("PAY-ONCE-BE: a purchase found by its activation row's time (none, old, new): the fake reads what the database reads", async () => {
      const at = (msAgo: number) => new Date(Date.now() - msAgo);
      const activation = { entrypoint: 'in_app_ps', state: 'succeeded' };
      await prisma.purchaseFanout.createMany({
        data: [
          { ...activation, purchase_id: ONCE, created_at: at(60_000) },
          { ...activation, purchase_id: SUB_P1, created_at: at(7_200_000) },
        ],
      });
      const where = { client_user_id: C3, fanout: { created_at: { gt: at(3_600_000) } } };
      const onDb = await prisma.clientPurchase.findMany({ where, select: { id: true } });
      const all = await prisma.clientPurchase.findMany({ include: { fanout: true } });
      expect(ids(all.filter((row) => matchWhere(row, where)))).toEqual(ids(onDb));
      expect(ids(onDb)).toEqual([ONCE]);
    });
  });
});

// TWO-SHEETS-BE (#ALM-E166) on real PostgreSQL: the same path records a one-time payment, then the
// client's other open payments for that package end in the database, and nothing else does. The
// sweep and the paid-twice check read through the activation row, which only a database can prove.
liveDescribe('TWO-SHEETS-BE one paid, the other open payments close, on real PostgreSQL', () => {
  const [BUYER, SELLER, ONCE, OTHER] = ['two-buyer', 'two-seller', 'two-once', 'two-other'];
  const CLOSED = { status: 'expired', stripe_client_secret: null, stripe_ephemeral_key: null };
  let prisma: PrismaService;
  let billing: BillingService;
  let splits: PurchaseSplitHandlerService;
  let down = false;
  const intents = new Map<string, string>();
  class SheetStripe extends StripeConnectApiService {
    retrievePaymentIntent = jest.fn(async (id: string) => {
      if (down) throw new Error('no answer');
      return { id, status: intents.get(id), latest_charge: `ch_${id}` };
    });
    cancelPaymentIntent = jest.fn(async (id: string) => {
      intents.set(id, 'canceled');
      return { id, status: 'canceled' };
    });
  }
  const stripe = new SheetStripe();
  const sheet = async (id: string, over: Record<string, unknown> = {}) => {
    intents.set(`pi_${id}`, 'requires_payment_method');
    await prisma.clientPurchase.create({
      data: {
        id,
        client_user_id: BUYER,
        coach_user_id: SELLER,
        package_id: ONCE,
        amount_cents: 1999,
        stripe_checkout_session_id: `pi_${id}`,
        stripe_payment_intent_id: `pi_${id}`,
        stripe_client_secret: `pi_${id}_secret_x`,
        stripe_ephemeral_key: 'ephemeral_x',
        idempotency_key: id,
        ...over,
      },
    });
  };
  const paid = (id: string) => {
    intents.set(`pi_${id}`, 'succeeded');
    const object = { id: `pi_${id}`, latest_charge: `ch_${id}`, amount: 1999, currency: 'usd' };
    return billing.handleEvent({
      id: `evt_two_${id}`,
      type: 'payment_intent.succeeded',
      data: { object },
    });
  };
  const row = (id: string) => prisma.clientPurchase.findUniqueOrThrow({ where: { id } });
  const told = (id: string) =>
    prisma.dripResolverMarker.count({ where: { purpose: 'one_time_paid_twice', purchase_id: id } });

  beforeAll(async () => {
    prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
    await prisma.$connect();
    await resetPublicSchema(prisma);
    await bootstrapTestSchema(prisma);
    for (const id of [BUYER, SELLER]) {
      await prisma.user.create({
        data: { id, supabase_id: id, email: `${id}@example.test`, name: id },
      });
    }
    for (const id of [ONCE, OTHER]) {
      await prisma.coachPackage.create({
        data: { id, coach_id: SELLER, name: id, amount_cents: 1999 },
      });
    }
    splits = Reflect.construct(PurchaseSplitHandlerService, [
      prisma,
      stripe,
      {},
      {},
      { findDueTransfers: jest.fn(async () => []) },
      {
        settleCharge: jest.fn(async () => ({
          status: 'settled',
          ledger_entries: 0,
          transfers_enqueued: 0,
        })),
        settlePurchase: jest.fn(async () => []),
        runSettlementSweep: jest.fn(async () => ({ settled: 0 })),
      },
    ]);
    const handler: CheckoutWebhookHandlerService = Reflect.construct(
      CheckoutWebhookHandlerService,
      [
        prisma,
        stripe,
        splits,
        undefined,
        undefined,
        new PurchaseFanoutService(undefined, undefined, undefined, prisma),
      ],
    );
    billing = Reflect.construct(BillingService, [
      prisma,
      { capture: jest.fn(), identify: jest.fn() },
      { write: jest.fn(async () => undefined), list: jest.fn(async () => []) },
      undefined,
      handler,
    ]);
  }, 180_000);
  beforeEach(async () => {
    down = false;
    stripe.cancelPaymentIntent.mockClear();
    await prisma.clientPurchase.deleteMany({ where: { client_user_id: BUYER } });
  });
  afterAll(async () => {
    if (prisma) await prisma.$disconnect();
  });

  it('l1 the other sheet and the open web payment end; another package, a monthly attempt and a later buy do not', async () => {
    await sheet('a1');
    await sheet('a2', { status: 'payment_failed' });
    await sheet('a3', { package_id: OTHER });
    await sheet('a4', { billing_type: 'recurring' });
    intents.set('pi_web1', 'requires_action');
    await prisma.guestCheckout.create({
      data: {
        id: 'web1',
        package_id: ONCE,
        stripe_payment_intent_id: 'pi_web1',
        guest_email: `${BUYER}@example.test`,
        guest_name: BUYER,
        idempotency_key: 'web1',
        expires_at: new Date(Date.now() + 86_400_000),
      },
    });
    await expect(paid('a1')).resolves.toEqual({ processed: true });
    expect(await row('a1')).toMatchObject({ status: 'paid', entitlement_active: true });
    expect(await row('a2')).toMatchObject(CLOSED);
    const web = await prisma.guestCheckout.findUniqueOrThrow({ where: { id: 'web1' } });
    expect(web.status).toBe('failed');
    expect(web.expires_at.getTime()).toBeLessThanOrEqual(Date.now());
    await sheet('a5');
    await splits.runTransferSweeper();
    for (const id of ['a3', 'a4', 'a5']) {
      expect(await row(id)).toMatchObject({
        status: 'pending',
        stripe_ephemeral_key: 'ephemeral_x',
      });
    }
    expect(stripe.cancelPaymentIntent.mock.calls.map((c) => c[0]).sort()).toEqual([
      'pi_a2',
      'pi_web1',
    ]);
    expect(await told('a2')).toBe(0);
  });

  it('l2 Stripe down during the close: the payment is recorded, the other sheet stays, and the sweep ends it', async () => {
    await sheet('b1');
    await sheet('b2');
    const run = paid('b1');
    down = true;
    await expect(run).resolves.toEqual({ processed: true });
    expect(await row('b1')).toMatchObject({ status: 'paid', entitlement_active: true });
    expect((await row('b2')).status).toBe('pending');
    down = false;
    await splits.runTransferSweeper();
    expect(await row('b2')).toMatchObject(CLOSED);
  });

  it('l3 the two paid events at the same moment: both stay paid, nothing is canceled, and exactly one is reported as paid twice', async () => {
    await sheet('c1');
    await sheet('c2');
    await Promise.all([paid('c1'), paid('c2')]);
    await splits.runTransferSweeper();
    expect([(await row('c1')).status, (await row('c2')).status]).toEqual(['paid', 'paid']);
    expect(stripe.cancelPaymentIntent).not.toHaveBeenCalled();
    expect((await told('c1')) + (await told('c2'))).toBe(1);
  });
});
