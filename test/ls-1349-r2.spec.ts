// AUDIT LS round 2 on PR 1349 (LS lens). Red cases: a sentence of the privacy page that the server breaks.
// No network: the Stripe client is a stand-in that only remembers what it was given.
import { ConfigService } from '@nestjs/config';
import { Test } from '@nestjs/testing';
import { CheckoutService } from '../src/checkout/checkout.service';
import { FeePolicyService } from '../src/connect/fees/fee-policy.service';
import { StripeConnectApiService } from '../src/connect/stripe-connect-api.service';
import { InviteCodesService } from '../src/invite-codes/invite-codes.service';
import { NotificationsService } from '../src/notifications/notifications.service';
import { PrismaService } from '../src/prisma.service';
import { renderTrustPage } from '../src/public-pages/trust-pages.html';
import { GuestCheckoutPiiScrubService } from '../src/storefront/guest-checkout-pii-scrub.service';
import { GuestCheckoutService } from '../src/storefront/guest-checkout.service';
import { SupabaseService } from '../src/supabase/supabase.service';

function line(start: string): string {
  const all = [...renderTrustPage('privacy').matchAll(/<(li|p)>([\s\S]*?)<\/\1>/g)].map((m) =>
    m[2]
      .replace(/<[^>]*>/g, ' ')
      .replace(/\s+/g, ' ')
      .trim(),
  );
  const found = all.filter((l) => l.startsWith(start));
  expect(found).toHaveLength(1);
  return found[0];
}

type Row = Record<string, unknown>;

/** A visitor starts a web purchase and leaves; 13 months later the nightly job runs. */
async function unfinishedPurchase(plan: Row): Promise<{ row: Row; atStripe: Row[] }> {
  const rows: Row[] = [];
  const customers = new Map<string, Row>();
  const pkg = {
    id: 'pkg-1',
    coach_id: 'coach-1',
    name: 'Made up package',
    description: null,
    amount_cents: 9900,
    currency: 'usd',
    interval: null,
    interval_count: 1,
    recurring_amount_cents: null,
    recurring_interval: null,
    trial_days: null,
    is_active: true,
    archived_at: null,
    published_at: new Date('2026-01-01'),
    share_token: 'made-up',
    share_link_enabled: true,
    coach: {
      id: 'coach-1',
      name: 'Made Up Coach',
      connect_account: {
        stripe_account_id: 'made-up-account',
        charges_enabled: true,
        payouts_enabled: true,
        details_submitted: true,
        disabled_reason: null,
      },
    },
    ...plan,
  };
  const update = async ({ data }: { data: Row }) => Object.assign(rows[0], data);
  const prisma = {
    coachPackage: { findUnique: async () => pkg },
    user: { findUnique: async () => null, findFirst: async () => null },
    emailSendLog: { findMany: async () => [] },
    guestCheckout: {
      findUnique: async () => null,
      findFirst: async () => null,
      findMany: async () => rows.filter((r) => !r.scrubbed_at),
      create: async ({ data }: { data: Row }) => {
        rows.push({ id: 'checkout-1', ...data });
        return rows[0];
      },
      update,
      updateMany: async (args: { data: Row }) => {
        await update(args);
        return { count: 1 };
      },
      deleteMany: async () => ({ count: 0 }),
    },
  };
  const payment = { id: 'made-up-payment', client_secret: 'made-up' };
  const stripe = {
    isConfigured: () => true,
    createPaymentIntent: async () => payment,
    createCustomer: async (given: { email?: string; name?: string }) => {
      customers.set('made-up-customer', { email: given.email, name: given.name });
      return { id: 'made-up-customer' };
    },
    deleteCustomer: async (id: string) => ({ id, deleted: customers.delete(id) }),
    createSubscription: async () => ({
      id: 'made-up-subscription',
      status: 'incomplete',
      latest_invoice: { payment_intent: payment },
    }),
  };
  const mod = await Test.createTestingModule({
    providers: [
      GuestCheckoutService,
      GuestCheckoutPiiScrubService,
      { provide: PrismaService, useValue: prisma },
      { provide: StripeConnectApiService, useValue: stripe },
      { provide: SupabaseService, useValue: {} },
      { provide: ConfigService, useValue: { get: () => undefined } },
      { provide: NotificationsService, useValue: {} },
      {
        provide: CheckoutService,
        useValue: {
          ensurePriceForPackage: async () => 'made-up-price',
          ensureRecurringPriceForPackage: async () => 'made-up-price',
        },
      },
      { provide: FeePolicyService, useValue: {} },
    ],
  }).compile();
  await mod.get(GuestCheckoutService).createIntent('made-up', {
    guest_name: 'Made Up Visitor',
    guest_phone: '+14155550100',
    guest_email: 'visitor@example.com',
    idempotency_key: '550e8400-e29b-41d4-a716-446655440000',
  });
  await mod.get(GuestCheckoutPiiScrubService).scrubBatch('salt');
  return { row: rows[0], atStripe: [...customers.values()] };
}

describe('B1: "Details from a web purchase you did not finish - up to 13 months."', () => {
  const said = () => line('Details from a web purchase you did not finish');

  it('holds for a package paid once: our row is cleared, and we made no customer at Stripe', async () => {
    const { row, atStripe } = await unfinishedPurchase({ billing_type: 'one_time' });
    expect(row).toMatchObject({ guest_name: 'REDACTED', guest_phone: null });
    expect(atStripe).toEqual([]);
  });

  it('a monthly package: the name and email we gave Stripe are gone too, or the line says Stripe keeps them', async () => {
    const { row, atStripe } = await unfinishedPurchase({
      billing_type: 'recurring',
      interval: 'month',
    });
    expect(row).toMatchObject({ guest_name: 'REDACTED', guest_phone: null });
    if (/Stripe/.test(said())) return;
    expect(atStripe).toEqual([]);
  });
});

describe('C1: what a person with the invite code sees of the coach', () => {
  it('the coach line names every part of the card', async () => {
    const service: InviteCodesService = Reflect.construct(InviteCodesService, [
      {
        coachProfile: {
          findUnique: async () => ({
            business_name: 'Made Up Gym',
            headline: 'Strength after forty',
            bio: 'A made up bio.',
            specialties: ['strength'],
            user: { id: 'coach-1', name: 'Made Up Coach', role: 'coach' },
          }),
        },
      },
      { capture: () => undefined },
    ]);
    const card = await service.previewCode('TGP-ABCDEFG');
    const [, seen] = /\(anyone with ([^)]*)\)/.exec(line('If you coach \u2014 your answers')) ?? [];
    expect(card).toMatchObject({ valid: true, headline: 'Strength after forty' });
    expect(card).toMatchObject({ specialties: ['strength'] });
    expect(seen).toMatch(/headline/);
    expect(seen).toMatch(/specialties/);
  });
});
