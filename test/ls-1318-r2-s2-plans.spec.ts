/**
 * LS-1318 round 2, seam S2: growth-project-backend#1318 (DEAUTH-MONEY-BE, this branch's first
 * parent) with #1319 (CONNECT-FOLLOWUP-BE, merged in for this run only).
 *
 * #1319: "Connect Stripe again" makes a disconnected coach a new Express account and, in the
 * same write, clears ConnectAccount.deauthorized_at.
 *
 * src/checkout/client-billing.service.ts (F1) picks a plan only while its coach's row reads
 * disconnected. A plan F1 has not ended when the coach reconnects, or one the client keeps
 * (Keep my plan) after the reconnect, is never picked again, and its subscription still names
 * the old, closed account (stripe_destination_account, its on_behalf_of): Stripe leaves its
 * renewals as uncharged drafts, so the client keeps access for nothing and the coach is never
 * paid for that client.
 *
 * Each case states what should happen; at this merge of the two heads each fails, except the
 * control. All ids are made up.
 */
import 'reflect-metadata';
import { Logger } from '@nestjs/common';
import { ClientBillingService } from '../src/checkout/client-billing.service';
import { DunningService } from '../src/checkout/dunning.service';
import { DunningEscalationClassifier } from '../src/checkout/dunning-v2/dunning-escalation.classifier';
import { DunningV2Dispatcher } from '../src/checkout/dunning-v2/dunning-v2.dispatcher';
import { DunningV2Renderer } from '../src/checkout/dunning-v2/dunning-v2.renderer';
import { DunningV2Service } from '../src/checkout/dunning-v2/dunning-v2.service';
import { DunningV2Telemetry } from '../src/checkout/dunning-v2/dunning-v2.telemetry';
import { ConnectService } from '../src/connect/connect.service';
import { FakePrisma, type FakeModelName } from './support/dunning-v2-fake-prisma';
import { FakeStripeBilling } from './support/fake-stripe-billing';

type Row = Record<string, unknown>;
// eslint-disable-next-line @typescript-eslint/no-explicit-any
const stub = (v: unknown): any => v;

const OLD = 'acct_test_old_closed';
const NEW = 'acct_test_new_express';

/** What markDeauthorized leaves on the row (src/connect/connect.service.ts). */
const disconnectedAccount = (coach: string, account: string): Row => ({
  coach_user_id: coach,
  stripe_account_id: account,
  country: 'US',
  default_currency: 'usd',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: true,
  requirements_due: null,
  disabled_reason: null,
  deauthorized_at: new Date(Date.now() - 3_600_000),
});

/** Stripe's answer for a brand-new Express account: nothing on until onboarding is done. */
const freshExpress = (id: string) => ({
  id,
  object: 'account',
  type: 'express',
  country: 'US',
  default_currency: 'usd',
  charges_enabled: false,
  payouts_enabled: false,
  details_submitted: false,
  requirements: {
    currently_due: ['external_account', 'tos_acceptance.date'],
    past_due: [],
    eventually_due: [],
    disabled_reason: 'requirements.past_due',
  },
});

/** The Stripe calls ConnectService makes on "Connect Stripe again". */
function connectStripe() {
  return {
    isConfigured: () => true,
    createExpressAccount: jest.fn(async () => freshExpress(NEW)),
    retrieveAccount: jest.fn(async (id: string) => freshExpress(id)),
    createAccountLink: jest.fn(async (args: { account: string }) => ({
      object: 'account_link',
      url: `https://connect.stripe.com/setup/e/${args.account}`,
      expires_at: 1_900_000_000,
      created: 1_899_999_700,
    })),
  };
}

/** The coach taps "Connect Stripe again": #1319's swap, through the real ConnectService. */
async function reconnect(prisma: object, coach: string): Promise<void> {
  const connect: ConnectService = Reflect.construct(ConnectService, [prisma, connectStripe()]);
  await connect.createOnboardingLink(coach, {});
}

const savedApp = process.env.FLY_APP_NAME;
const savedReturn = process.env.STRIPE_CONNECT_RETURN_URL;
const savedRefresh = process.env.STRIPE_CONNECT_REFRESH_URL;
beforeEach(() => {
  process.env.FLY_APP_NAME = 'tgp-ls-1318-r2-test';
  delete process.env.STRIPE_CONNECT_RETURN_URL;
  delete process.env.STRIPE_CONNECT_REFRESH_URL;
  jest.spyOn(Logger.prototype, 'log').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'warn').mockImplementation(() => undefined);
  jest.spyOn(Logger.prototype, 'error').mockImplementation(() => undefined);
});
afterEach(() => {
  jest.restoreAllMocks();
  if (savedApp === undefined) delete process.env.FLY_APP_NAME;
  else process.env.FLY_APP_NAME = savedApp;
  if (savedReturn !== undefined) process.env.STRIPE_CONNECT_RETURN_URL = savedReturn;
  if (savedRefresh !== undefined) process.env.STRIPE_CONNECT_REFRESH_URL = savedRefresh;
});

// ── S2: a plan of a coach who reconnects ────────────────────────────────────

const PERIOD_END = new Date(Math.floor((Date.now() + 20 * 86_400_000) / 1000) * 1000);

/** The dunning fake plus ClientPurchase.coach -> User and User.connect_account -> ConnectAccount. */
class SeamFakePrisma extends FakePrisma {
  private static readonly REL: Record<
    string,
    Record<string, { model: FakeModelName; local: string; foreign: string }>
  > = {
    clientPurchase: { coach: { model: 'user', local: 'coach_user_id', foreign: 'id' } },
    user: { connect_account: { model: 'connectAccount', local: 'id', foreign: 'coach_user_id' } },
  };

  override matches(model: string, row: Row, where: Row | undefined): boolean {
    const rels = SeamFakePrisma.REL[model];
    if (!where || !rels) return super.matches(model, row, where);
    const rest: Row = {};
    for (const [key, cond] of Object.entries(where)) {
      const rel = rels[key];
      if (!rel || cond === undefined) {
        rest[key] = cond;
        continue;
      }
      const related = this.store[rel.model].find((r) => r[rel.foreign] === row[rel.local]);
      const c = cond as Row | null;
      const inner = c !== null && 'is' in c ? (c.is as Row | null) : c;
      if (inner === null ? !!related : !related || !this.matches(rel.model, related, inner)) {
        return false;
      }
    }
    return super.matches(model, row, rest);
  }
}

function planWorld() {
  const fake = new SeamFakePrisma();
  const prisma = fake.client();
  const stripe = new FakeStripeBilling();
  const telemetry = new DunningV2Telemetry();
  const dispatcher = new DunningV2Dispatcher(
    new DunningEscalationClassifier(),
    new DunningV2Renderer(),
    telemetry,
    stub({
      pushToUser: jest.fn(async () => true),
      pushToCoach: jest.fn(async () => true),
      createNotification: jest.fn(async () => ({ id: 'n-1' })),
    }),
    stub({ send: jest.fn(async () => ({ ok: true })) }),
    stub({ emit: jest.fn(async () => undefined) }),
  );
  const v2 = new DunningV2Service(prisma, telemetry, dispatcher, stub(stripe));
  const v1 = new DunningService(prisma, stub(stripe));
  const billing = new ClientBillingService(prisma, stub(stripe), v1, v2, undefined);
  fake.seed('user', {
    id: 'coach-s2',
    role: 'coach',
    email: null,
    deletion_confirmed_at: null,
    deleted_at: null,
  });
  fake.seed('connectAccount', { id: 'ca-s2', ...disconnectedAccount('coach-s2', OLD) });
  return { fake, prisma, stripe, billing };
}
type PlanWorld = ReturnType<typeof planWorld>;

/** A paid monthly plan sold on `account` (checkout writes it to stripe_destination_account). */
function plan(w: PlanWorld, id: string, account: string): void {
  const sub = `sub_test_${id}`;
  w.fake.seed('clientPurchase', {
    id,
    client_user_id: `client-${id}`,
    coach_user_id: 'coach-s2',
    package_id: 'pkg-s2',
    status: 'active',
    entitlement_active: true,
    billing_type: 'recurring',
    amount_cents: 4_900,
    currency: 'usd',
    stripe_subscription_id: sub,
    stripe_destination_account: account,
    current_period_end: PERIOD_END,
    access_expires_at: PERIOD_END,
    cancel_at_period_end: false,
    canceled_at: null,
    moved_away_at: null,
    renewal_off_for_deletion_at: null,
    created_at: new Date(Date.UTC(2026, 9, 1)),
  });
  w.stripe.subs.set(sub, {
    id: sub,
    status: 'active',
    customer: 'cus_test_client',
    current_period_end: Math.floor(PERIOD_END.getTime() / 1000),
    default_payment_method: 'pm_test_1',
    cancel_at_period_end: false,
    latest_invoice: null,
  });
  w.stripe.addInvoice({
    id: `in_test_${id}_paid`,
    subscription: sub,
    amount_due: 4_900,
    status: 'paid',
    amount_paid: 4_900,
    amount_remaining: 0,
  });
}

const purchase = (w: PlanWorld, id: string) => w.fake.find('clientPurchase', { id }) as Row;

describe('S2: a plan sold on the closed account still ends after its coach reconnects', () => {
  it('the coach taps "Connect Stripe again" before F1 reached the plan: the next F1 run still turns its renewal off', async () => {
    const w = planWorld();
    plan(w, 's2a', OLD);
    await reconnect(w.prisma, 'coach-s2');
    expect(w.fake.find('connectAccount', { coach_user_id: 'coach-s2' })).toMatchObject({
      stripe_account_id: NEW,
      deauthorized_at: null,
    });

    const out = await w.billing.endPlansOfDisconnectedCoaches();
    expect(out).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.subs.get('sub_test_s2a')?.cancel_at_period_end).toBe(true);
    expect(purchase(w, 's2a')).toMatchObject({ status: 'active', cancel_at_period_end: true });
  });

  it('the client taps Keep my plan after the reconnect: the next F1 run turns renewal off again, as it does before the reconnect', async () => {
    const w = planWorld();
    plan(w, 's2b', OLD);
    expect(await w.billing.endPlansOfDisconnectedCoaches()).toEqual({
      ended: 1,
      ended_now: 0,
      failed: 0,
    });
    await reconnect(w.prisma, 'coach-s2');

    // Keep my plan (SubscriptionCheckoutService.resumePlan): nothing bars it (keepBarred reads
    // only the move and deletion marks), Stripe turns renewal back on and the row follows Stripe.
    Object.assign(w.stripe.subs.get('sub_test_s2b') as object, { cancel_at_period_end: false });
    Object.assign(purchase(w, 's2b'), { cancel_at_period_end: false });

    const out = await w.billing.endPlansOfDisconnectedCoaches();
    expect(out).toEqual({ ended: 1, ended_now: 0, failed: 0 });
    expect(w.stripe.subs.get('sub_test_s2b')?.cancel_at_period_end).toBe(true);
  });

  it('control: a plan sold on the new account after the reconnect is left alone', async () => {
    const w = planWorld();
    await reconnect(w.prisma, 'coach-s2');
    plan(w, 's2c', NEW);
    expect(await w.billing.endPlansOfDisconnectedCoaches()).toEqual({
      ended: 0,
      ended_now: 0,
      failed: 0,
    });
    expect(w.stripe.calls).toEqual([]);
  });
});
