// MONEY-EMAILS-BE - sends the email of a failed plan payment and the one of an
// unfinished checkout through their real services and the real EmailService.
// Only the database (StatefulPrisma), the token library and the mail provider's
// HTTP call are doubles, so `mails` holds what the provider would have received.
import { ConfigService } from '@nestjs/config';
import { Prisma } from '@prisma/client';
import type { AnalyticsService } from '../../src/analytics/analytics.service';
import type { AuditService } from '../../src/audit/audit.service';
import { BillingService } from '../../src/billing/billing.service';
import { EmailService } from '../../src/email/email.service';
import { PrismaService } from '../../src/prisma.service';
import { CheckoutRecoveryService } from '../../src/storefront/checkout-recovery.service';
import type { SentMail } from './nudge-email-harness';
import { StatefulPrisma } from './stateful-prisma';
import { partialDouble } from './typed-double';

// The shared double of this library cannot sign. The token here is the claims
// themselves, so a test reads from the link whose checkout it opens.
jest.mock('jose', () => ({
  jwtVerify: jest.fn(),
  SignJWT: class {
    constructor(private readonly claims: Record<string, unknown>) {}
    setProtectedHeader = () => this;
    setJti = () => this;
    setIssuedAt = () => this;
    setExpirationTime = (time: string) => {
      this.claims.runs_out = time;
      return this;
    };
    sign = async () => Buffer.from(JSON.stringify(this.claims)).toString('base64url');
  },
}));

const HTML_SIGNS: Record<string, string> = {
  '&lt;': '<',
  '&gt;': '>',
  '&quot;': '"',
  '&#x27;': "'",
  '&#x3D;': '=',
  '&amp;': '&',
};

/** An email as a person reads it: the lines of its text, from top to bottom. */
export function mailText(html: string): string[] {
  const parts = html.replace(/\s+/g, ' ').match(/<[^>]*>|[^<]+/g) ?? [];
  return parts
    .map((part) => (part[0] !== '<' ? part : /^<(h1|p|a|td)\b/.test(part) ? '\n' : ''))
    .join('')
    .replace(/&(lt|gt|quot|amp|#x27|#x3D);/g, (sign) => HTML_SIGNS[sign])
    .split('\n')
    .map((line) => line.trim())
    .filter(Boolean);
}

/** The real EmailService over `db`, and every email that left it. */
export function mailbox(db: StatefulPrisma, settings: Record<string, string> = {}) {
  db.model('emailSendLog', [['id'], ['idempotency_key']]);
  const insert = db.emailSendLog.create;
  // The service knows a key that is taken by the class of the real client's error.
  db.emailSendLog.create = (args: unknown) =>
    insert(args).catch((err: { code?: string }) => {
      if (err.code !== 'P2002') throw err;
      throw new Prisma.PrismaClientKnownRequestError('key taken', {
        code: 'P2002',
        clientVersion: 'test',
      });
    });
  const mails: SentMail[] = [];
  const provider = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) !== 'https://api.resend.com/emails') throw new Error('unexpected host');
    mails.push(JSON.parse(String(init?.body)));
    return new Response(JSON.stringify({ id: `mail-${mails.length}` }), { status: 200 });
  });
  const config = new ConfigService({
    EMAIL_TRANSPORT: 'resend',
    RESEND_API_KEY: 'test-key',
    EMAIL_FROM_ADDRESS: 'team@example.com',
    ...settings,
  });
  const prisma: PrismaService = Object.assign(Object.create(PrismaService.prototype), db);
  const email = new EmailService(prisma, config);
  return { db, mails, config, prisma, email, restore: () => provider.mockRestore() };
}

/** Fixes the time of day, and nothing else: timers run as they do in production. */
export function clockAt(now: string): void {
  jest.useFakeTimers({
    now: new Date(now),
    doNotFake: ['nextTick', 'queueMicrotask', 'setImmediate', 'setTimeout', 'setInterval'],
  });
}

const PLAN_COACH = 'coach-1';

/** A coach whose plan payment fails: `send` hands the event of Stripe to BillingService. */
export function failedPlanPayment(
  coach: { name?: string | null; zone?: string; billingEmail?: string } = {},
) {
  const db = new StatefulPrisma();
  db.model('user');
  db.model('notificationPreferences', [['user_id']]);
  db.model('coachProfile', [['user_id']]);
  db.model('coachSubscription', [['coach_id']]);
  db.model('paymentFailure');
  db.model('stripeProcessedEvent', [['stripe_event_id']]);
  const { name = 'Sam', zone, billingEmail } = coach;
  db.user.rows.push({ id: PLAN_COACH, email: 'sam@example.com', name });
  db.coachProfile.rows.push({
    user_id: PLAN_COACH,
    stripe_customer_id: 'customer-1',
    timezone: zone ?? null,
  });
  db.coachSubscription.rows.push({
    coach_id: PLAN_COACH,
    status: 'active',
    billing_email: billingEmail ?? null,
  });
  const box = mailbox(db);
  const billing = new BillingService(
    box.prisma,
    partialDouble<AnalyticsService>({ capture: jest.fn() }),
    partialDouble<AuditService>({ write: jest.fn() }),
    undefined,
    undefined,
    box.email,
  );
  return {
    ...box,
    billing,
    send: (invoice: Record<string, unknown> = {}, id = 'evt_1') =>
      billing.handleEvent({
        id,
        type: 'invoice.payment_failed',
        data: {
          object: {
            id: 'invoice-1',
            customer: 'customer-1',
            amount_due: 4900,
            currency: 'usd',
            ...invoice,
          },
        },
      }),
  };
}

export const SHARE = 'share-token-0123456789';
export const BUYER = 'alex@example.com';

/**
 * A buyer who left a checkout open. `send` asks for the link as the routes do and waits for the
 * email, which goes out behind the answer.
 */
export function unfinishedCheckout(
  row: { checkout?: Record<string, unknown>; package?: Record<string, unknown> } = {},
) {
  const db = new StatefulPrisma();
  db.model('coachPackage');
  db.model('guestCheckout');
  db.relations.package = (r) =>
    db.coachPackage.rows.find((p: { id: string }) => p.id === r.package_id) ?? null;
  db.coachPackage.rows.push({
    id: 'package-1',
    share_token: SHARE,
    name: 'Strength Plan',
    recurring_amount_cents: null,
    recurring_interval: null,
    recurring_interval_count: null,
    ...row.package,
  });
  db.guestCheckout.rows.push({
    id: 'checkout-1',
    package_id: 'package-1',
    status: 'pending',
    guest_email: BUYER,
    guest_name: 'Alex',
    created_at: new Date(),
    expires_at: new Date(Date.now() + 3_600_000),
    package_snapshot: {
      name: 'Strength Plan',
      price_cents: 4900,
      currency: 'usd',
      billing_type: 'recurring',
      interval: 'month',
      interval_count: 1,
    },
    ...row.checkout,
  });
  const box = mailbox(db, { CHECKOUT_RECOVERY_SECRET: 's'.repeat(48) });
  const recovery = new CheckoutRecoveryService(box.prisma, box.config, box.email);
  const mailing = jest.spyOn(recovery, 'mailRecoveryLink');
  /** Waits for the emails that go out behind the answer. */
  const mailed = () => Promise.all(mailing.mock.results.map((result) => result.value));
  return {
    ...{ ...box, recovery, mailed },
    send: async (email = BUYER) => {
      const answer = await recovery.sendRecoveryLink(SHARE, email);
      await mailed();
      return answer;
    },
  };
}
