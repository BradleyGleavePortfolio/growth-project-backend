// btest LO-1310-2 on real PostgreSQL (AUDIT LO round 2 on b#1310). Red at 133278ab.
// The guard's read where (unclear-attempt-guard.ts:93-98) has `package_id: { not: undefined }`
// inside an OR when no package is left out (payment-intent, and every same-key replay). Prisma
// leaves the undefined filter out and drops that OR member, so the OR Prisma sends is only
// `idempotency_key LIKE 'pi-<client>-%'`: a renewing attempt is never read on those paths.
// Gated on MWB3_TEST_DATABASE_URL, like test/checkout-settlement.live.spec.ts. Run:
//   MWB3_TEST_DATABASE_URL=<throwaway db> npx jest test/btest-lo-1310r2.live.spec.ts --runInBand
import { ServiceUnavailableException } from '@nestjs/common';
import { CheckoutService } from '../src/checkout/checkout.service';
import { refuseWhileAttemptUnclear } from '../src/checkout/unclear-attempt-guard';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { PrismaService } from '../src/prisma.service';
import { bootstrapTestSchema } from './utils/bootstrap-test-schema';
import { resetPublicSchema } from './utils/reset-public-schema';

const DB_URL = process.env.MWB3_TEST_DATABASE_URL || '';
const liveDescribe = DB_URL ? describe : describe.skip;
const [CLIENT, COACH, ONCE_A, SUB_B] = ['lo2-client', 'lo2-coach', 'lo2-once-a', 'lo2-sub-b'];
const KEY_A = '00000000-0000-4000-8000-00000000000a';
const KEY_A2 = '00000000-0000-4000-8000-0000000000a2';
const wire = <T>(value: object): T => value as T;

class StripeStub extends StripeConnectApiService {
  createPaymentIntent = jest.fn(async () => ({ id: 'pi_new', client_secret: 'pi_new_secret_x' }));
  createEphemeralKey = jest.fn(async () => ({ secret: 'ek_new_secret_x' }));
  // One-time A's own PaymentIntent: its sheet was closed, so it cannot charge.
  retrievePaymentIntent = jest.fn(async (id: string) => ({
    id,
    status: 'requires_payment_method',
  }));
}

liveDescribe(
  'LO-1310-2 B1 on PostgreSQL — with no package left out, the guard reads a renewing attempt',
  () => {
    let prisma: PrismaService;
    let checkout: CheckoutService;
    const stripe = new StripeStub();
    beforeAll(async () => {
      prisma = new PrismaService({ datasources: { db: { url: DB_URL } } });
      await prisma.$connect();
      await resetPublicSchema(prisma);
      await bootstrapTestSchema(prisma);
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
    afterAll(async () => {
      await prisma?.$disconnect();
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
      const read = refuseWhileAttemptUnclear(
        prisma,
        {
          paymentIntent: async (id) => ({ id, status: 'requires_payment_method' }),
          subscription: async () => 'processing',
        },
        { clientId: CLIENT, coachId: COACH, exceptKey: `sub-${CLIENT}-${'a'.repeat(8)}` },
      );
      await expect(read).rejects.toBeInstanceOf(ServiceUnavailableException);
    });
  },
);
