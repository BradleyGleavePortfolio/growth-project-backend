// PAY-ONCE-BE — a one-time package is not sold again to the client who paid it less than an hour ago.
//
// unclear-attempt-guard.ts answers the minutes before a payment is recorded: its attempt is still
// open, and Stripe says it may charge. Once it is recorded that guard has nothing left to read, and
// a client told to "wait a few seconds, then start again" came back with a new key and paid twice.
// This is the hour after: such a start gets the answer of a finished payment (409
// PAYMENT_ALREADY_COMPLETE), and nothing is reserved or sent to Stripe.
//
// Why an hour: a slow confirmation settles in minutes, and a client who really wants a second one
// can buy it after that.
import { Logger } from '@nestjs/common';
import type { Prisma } from '@prisma/client';

const logger = new Logger('JustPaidGuard');

export const JUST_PAID_WINDOW_MS = 60 * 60 * 1000;

/**
 * Did this client pay this one-time package less than an hour ago, and is that purchase in force?
 *
 * The time is the activation row's created_at: written once, in the transaction that records the
 * payment, and never moved. The purchase's own created_at is when the sheet was opened, and its
 * updated_at moves with every later write. One read, on the index (client_user_id, status) and the
 * activation row's unique purchase_id.
 */
export async function paidWithinTheHour(
  db: Pick<Prisma.TransactionClient, 'clientPurchase'>,
  clientId: string,
  packageId: string,
): Promise<boolean> {
  const now = Date.now();
  const paid = await db.clientPurchase.findFirst({
    where: {
      client_user_id: clientId,
      package_id: packageId,
      // A refund, a dispute and an ended purchase each have their own status.
      status: 'paid',
      entitlement_active: true,
      billing_type: 'one_time',
      // A gift, an invite grant or a free claim names its source; a Stripe payment has none.
      source: null,
      // Stamped when the client left the coach who sold it, or that coach removed the client.
      moved_away_at: null,
      OR: [{ access_expires_at: null }, { access_expires_at: { gt: new Date(now) } }],
      fanout: { created_at: { gt: new Date(now - JUST_PAID_WINDOW_MS) } },
    },
    select: { id: true },
  });
  if (!paid) return false;
  // Ids only: no email, name, amount, secret, key or Stripe id.
  logger.log(
    `billing.payment_start_already_paid purchase=${paid.id} client=${clientId} package=${packageId}`,
  );
  return true;
}
