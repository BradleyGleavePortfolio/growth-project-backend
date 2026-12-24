import { Logger } from '@nestjs/common';
import { isConnectAccountReadyForSale, readinessRow } from '../connect/connect-readiness';
import type { ConnectService } from '../connect/connect.service';
import type { PrismaService } from '../prisma.service';

const logger = new Logger('ShareReadiness');

/**
 * INVITE-GET-PAID-BE: `share_needs_get_paid` for one coach's link and codes, in the order given.
 * The owner's rule (ALM-D119, #ALM-E131, #DYN-E29 "make all coaches sign up for stripe payouts"): no
 * link and no code is shared before Get paid is finished, whatever it gives, free ones too. So it is
 * true for every one that still takes new clients while the coach cannot sell now (the checkouts' own
 * rule). One account read for the whole list; a row that reads not ready is read again from Stripe at
 * most once a minute (readinessRow). Only the answer says so: no code, link or join is refused. A read
 * that throws leaves the field out, so the link and the list never fail because of this check.
 */
export async function shareNeedsGetPaid(
  db: PrismaService | undefined,
  connect: ConnectService | undefined,
  coachId: string,
  takesNewClients: boolean[],
): Promise<Array<boolean | undefined>> {
  if (!db) return takesNewClients.map(() => undefined); // hand-built test wiring only
  try {
    const saved = await db.connectAccount.findUnique({ where: { coach_user_id: coachId } });
    const ready = !!saved && isConnectAccountReadyForSale(await readinessRow(saved, connect));
    return takesNewClients.map((takes) => takes && !ready);
  } catch (err) {
    if (err) throw err;
    logger.warn(
      `share_needs_get_paid left out: class=${err instanceof Error ? err.name : 'other'}`,
    );
    return takesNewClients.map(() => undefined);
  }
}
