import type { Logger } from '@nestjs/common';
import * as Sentry from '@sentry/node';
import { errorLabel } from '../checkout/error-label';
import { MONEY_ALERTS_RUNBOOK } from '../observability/money-alert-fields';
import type { PrismaService } from '../prisma.service';

// PAID-NO-ACCOUNT-BE: somebody paid on the web and every try to make the account failed. Nothing
// tries again after that, so a person at TGP hears of it once, with our id of the web checkout and
// the page that says what to do ("A client paid on the web and has no account"). So too when Stripe
// could not be read until the looks at a payment were used up: then nobody knows if the buyer paid.

export const PAID_NO_ACCOUNT_CODE = 'WEB_PAID_NO_ACCOUNT';
/** DripResolverMarker purpose: one alert per payment, for good. */
const PAID_NO_ACCOUNT_MARKER = 'web_paid_no_account';

/** last_error of a row while the last look at its payment could not read Stripe. */
export const STRIPE_UNREAD = 'stripe';

/** What did not answer, by the first part of last_error. The text itself never leaves the server. */
const STOPPED_AT: ReadonlyMap<string, string> = new Map([
  ['supabase', 'login_service'],
  ['dest_account', 'coach_account'],
  ['db', 'database'],
  [STRIPE_UNREAD, 'stripe'],
]);

/** Never throws: an alert that fails changes nothing for the buyer. */
export async function reportPaidNoAccount(
  { prisma, logger }: { prisma: PrismaService; logger: Logger },
  webCheckoutId: string,
  lastError: string,
): Promise<void> {
  try {
    const claimed = await prisma.dripResolverMarker.createMany({
      data: [{ purpose: PAID_NO_ACCOUNT_MARKER, purchase_id: webCheckoutId, content_id: '-' }],
      skipDuplicates: true,
    });
    if (claimed.count === 0) return;
    Sentry.captureMessage('web payment without an account', {
      level: 'error',
      fingerprint: ['web-paid-no-account', webCheckoutId],
      tags: { code: PAID_NO_ACCOUNT_CODE },
      extra: {
        web_checkout_id: webCheckoutId,
        stopped_at: STOPPED_AT.get(lastError.split(':')[0]) ?? 'unknown',
        runbook: MONEY_ALERTS_RUNBOOK,
      },
    });
  } catch (err) {
    logger.error(
      `${PAID_NO_ACCOUNT_CODE} alert not sent web_checkout=${webCheckoutId} reason=${errorLabel(err)}`,
    );
  }
}
