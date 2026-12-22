// STORE-LINKS-BE - sends the emails that are written inside
// guest-checkout.service.ts (no template file) through the real
// GuestCheckoutService. Only the database, the config and the mail provider's
// HTTP call are doubles, so `mails` holds what the provider would have received.
import { ConfigService } from '@nestjs/config';
import type { CheckoutService } from '../../src/checkout/checkout.service';
import type { StripeConnectApiService } from '../../src/connect/stripe-connect-api.service';
import type { FeePolicyService } from '../../src/connect/fees/fee-policy.service';
import type { NotificationsService } from '../../src/notifications/notifications.service';
import type { PrismaService } from '../../src/prisma.service';
import { GuestCheckoutService } from '../../src/storefront/guest-checkout.service';
import type { SupabaseService } from '../../src/supabase/supabase.service';
import { stub } from '../utils/trial-fakes';
import { hrefs, type SentMail } from './nudge-email-harness';

/** The sign-in service's own confirm address: the one link of these emails that is not ours. */
export const CONFIRM_LINK = 'https://auth.example.com/confirm';
export const SHARE_TOKEN = 'tok_store_links_012345';

const ENDINGS = {
  'guest-welcome-new': { status: 'converted' },
  'guest-welcome-existing': { status: 'converted' },
  'guest-trial-refused': {
    status: 'conversion_failed_terminal',
    last_error: 'trial_already_used',
  },
  'guest-trial-not-started': { status: 'failed' },
} as const;
export type GuestEmail = keyof typeof ENDINGS;
export const GUEST_EMAILS = Object.keys(ENDINGS) as GuestEmail[];

/** The email as the provider gets it, its links, and the name it is recorded under. */
export async function sendGuestEmail(
  email: GuestEmail,
  settings: Record<string, string> = {},
): Promise<{ mail: SentMail; links: string[]; recordedAs: string }> {
  const checkout = {
    id: 'gc-1',
    last_error: null,
    ...ENDINGS[email],
    stripe_payment_intent_id: 'seti_storelinks',
    guest_email: 'jane@example.com',
    guest_name: 'Jane',
    package_id: 'pkg-1',
    created_at: new Date('2026-12-22T10:00:00Z'),
    package: { name: 'Monthly Coaching', share_token: SHARE_TOKEN, coach: { name: 'Alex' } },
  };
  const recorded: string[] = [];
  const prisma = {
    guestCheckout: { findUnique: async () => checkout, findFirst: async () => null },
    emailSendLog: {
      findMany: async () => [],
      create: async (args: { data: { template_key: string } }) => {
        recorded.push(args.data.template_key);
      },
      update: async () => ({}),
    },
  };
  const service = new GuestCheckoutService(
    stub<PrismaService>(prisma),
    stub<StripeConnectApiService>({}),
    stub<SupabaseService>({}),
    new ConfigService({
      RESEND_API_KEY: 'test-key',
      EMAIL_FROM_ADDRESS: 'team@example.com',
      ...settings,
    }),
    stub<NotificationsService>({}),
    stub<CheckoutService>({}),
    stub<FeePolicyService>({}),
  );
  const mails: SentMail[] = [];
  const fetchSpy = jest.spyOn(global, 'fetch').mockImplementation(async (input, init) => {
    if (String(input) !== 'https://api.resend.com/emails')
      throw new Error('unexpected host in a test');
    mails.push(JSON.parse(String(init?.body)));
    return new Response('{}', { status: 200 });
  });
  try {
    if (email === 'guest-welcome-new') {
      const row = stub<Parameters<(typeof service)['sendWelcomeEmail']>[0]>(checkout);
      await service['sendWelcomeEmail'](row, CONFIRM_LINK);
    } else {
      await service.sendOutcomeMail(checkout.id, { opening: true });
    }
  } finally {
    fetchSpy.mockRestore();
  }
  if (mails.length !== 1) throw new Error(`expected one email, the provider got ${mails.length}`);
  return { mail: mails[0], links: hrefs(mails[0].html), recordedAs: recorded[0] };
}
