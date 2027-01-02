import type { Prisma } from '@prisma/client';
import type { GrantSource } from '../invite-grant/invite-grant.service';

// FREE-PACKAGE-BE (owner #DYN-E133): what the coach reads when somebody gets a package for nothing.

const FREE: readonly GrantSource[] = ['invite_grant:free', 'free_package_claim'];

/**
 * Nothing was paid and nothing will be charged. Every sale through Stripe has no source, a free trial of a paid
 * package with it, and a prepaid grant was paid to the coach outside the app: both stay "just bought".
 */
export const isFreeGrant = (source: string | null): boolean => FREE.some((free) => free === source);

/** The mark InviteGrantService puts into the grant of a join: until then this was not the coach's client. */
export const joinedWithIt = (grantMetadata: Prisma.JsonValue | undefined): boolean =>
  (grantMetadata as { new_client?: unknown } | null | undefined)?.new_client === true;

/**
 * `who` and `packageName` are null when there is none or it can not be read. An account deletion cuts the name out of
 * these sentences by the words after it (account-deletion/others-notifications.ts): change both together.
 */
export function freePackageNotice(who: string | null, packageName: string | null, isNew: boolean) {
  const named = packageName && (/[.!?]$/.test(packageName) ? packageName : `${packageName}.`);
  const body = isNew
    ? (who ? `${who} is a new client.` : 'A new client joined.') +
      (named ? ` Free package: ${named}` : '')
    : `${who ?? 'A client'} has a new free package${named ? `: ${named}` : '.'}`;
  // The phones show `title` in the place of their own "New purchase".
  const title = isNew ? 'New client' : 'New free package';
  return { body, payload: { is_free: true, is_new_client: isNew, title } };
}
