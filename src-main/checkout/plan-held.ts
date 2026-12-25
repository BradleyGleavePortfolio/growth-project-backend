// PAY-ONCE-2-BE — does this client already have this package? One question for every door.
//
// These are the app's two reads of a repeating package (subscription-intent, R1-2 and decide),
// moved here word for word so the web form asks the same ones and gives the same answers. Before
// that the web form never asked, and sold a client a second subscription of the plan they pay for.
import type { ClientPurchase, Prisma } from '@prisma/client';
import { alreadyActive, alreadyIncluded } from './subscription-errors';
import { LIVE_SUBSCRIPTION_STATUSES } from './subscription-plan';

type Purchases = Pick<Prisma.TransactionClient, 'clientPurchase'>;

/**
 * R1-2 — an entitled row for this package that is not a subscription: an
 * invite-code grant (free / prepaid), a free claim, or a one-time purchase
 * still inside its access window.
 */
export function findIncluded(
  db: Purchases,
  clientId: string,
  packageId: string,
): Promise<ClientPurchase | null> {
  return db.clientPurchase.findFirst({
    where: {
      client_user_id: clientId,
      package_id: packageId,
      entitlement_active: true,
      stripe_subscription_id: null,
      OR: [{ access_expires_at: null }, { access_expires_at: { gt: new Date() } }],
    },
    orderBy: { created_at: 'desc' },
  });
}

/**
 * The client's running subscription for this package. A trial counts once it started (card saved);
 * before that it is an open attempt. An ended plan is not one: it can always be bought again.
 */
export function findLivePlan(
  db: Purchases,
  clientId: string,
  packageId: string,
): Promise<ClientPurchase | null> {
  return db.clientPurchase.findFirst({
    where: {
      client_user_id: clientId,
      package_id: packageId,
      billing_type: 'recurring',
      stripe_subscription_id: { not: null },
      OR: [
        { entitlement_active: true },
        { trial_started_at: { not: null }, status: 'trialing' },
        { status: { in: [...LIVE_SUBSCRIPTION_STATUSES] } },
      ],
    },
    orderBy: { created_at: 'desc' },
  });
}

/** Both questions, with the answer a person reads in the app (409), or nothing when it is free to buy. */
export async function refusePlanHeld(
  db: Purchases,
  clientId: string,
  packageId: string,
): Promise<void> {
  const included = await findIncluded(db, clientId, packageId);
  if (included) throw alreadyIncluded(included);
  const live = await findLivePlan(db, clientId, packageId);
  if (live) throw alreadyActive(live);
}
