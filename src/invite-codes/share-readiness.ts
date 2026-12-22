import { Logger } from '@nestjs/common';
import type { InviteGrantMode } from '@prisma/client';
import { isConnectAccountReadyForSale, readinessRow } from '../connect/connect-readiness';
import type { ConnectService } from '../connect/connect.service';
import type { PrismaService } from '../prisma.service';
import { findJoinPackage, joinGrantMode } from './join-package';

const logger = new Logger('ShareReadiness');

/** What a link or code gives; null when it takes no new client any more. */
export type SharePick = { package_id: string | null; grant_mode: InviteGrantMode } | null;

const keyOf = (pick: NonNullable<SharePick>) => `${pick.grant_mode} ${pick.package_id}`;

/**
 * INVITE-GET-PAID-BE (ALM-D119, #ALM-E131): `share_needs_get_paid` for one coach's link and codes, in
 * the order given. True when a new client on it would pay in the app (the join's own two functions)
 * and the coach cannot sell now (the checkouts' own rule), so the phone shows "Finish Get paid setup
 * to share this package." in place of Share. A ready coach costs one account read; otherwise one
 * package answer per different pick, never one per code. Nothing is created. A read that throws
 * leaves the field out of the answer: the link never fails because of this check.
 */
export async function shareNeedsGetPaid(
  db: PrismaService | undefined,
  connect: ConnectService | undefined,
  coachId: string,
  picks: SharePick[],
): Promise<Array<boolean | undefined>> {
  if (!db) return picks.map(() => undefined); // hand-built test wiring only
  try {
    const saved = await db.connectAccount.findUnique({ where: { coach_user_id: coachId } });
    if (saved && isConnectAccountReadyForSale(await readinessRow(saved, connect))) {
      return picks.map(() => false);
    }
    const paid = new Map<string, boolean>();
    for (const pick of picks) {
      if (!pick || paid.has(keyOf(pick))) continue;
      const pkg = await findJoinPackage(db, coachId, pick.package_id);
      paid.set(keyOf(pick), !!pkg && joinGrantMode(pkg, pick) === 'none');
    }
    return picks.map((pick) => !!pick && paid.get(keyOf(pick)) === true);
  } catch (err) {
    logger.warn(
      `share_needs_get_paid left out: class=${err instanceof Error ? err.name : 'other'}`,
    );
    return picks.map(() => undefined);
  }
}
