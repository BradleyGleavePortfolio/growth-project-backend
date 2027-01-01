import type { Prisma, ScheduledDrop } from '@prisma/client';
import { BUYER_VISIBLE_DROP_STATUSES, buyerDropStatus } from './drop-status';
import { isCheckIn } from './drip-fire-at';
import { RUNS_ALREADY } from './welcome-package';

const NAMES: Readonly<Record<string, string>> = {
  workout_program: 'Program',
  workout_plan: 'Workout',
  meal_plan: 'Meal plan',
  auto_message: 'Message',
  video: 'Video',
  pdf: 'File',
};

/** What the coach reads for a piece of a package: its own title, else what it is. */
export function pieceName(
  drop: Pick<ScheduledDrop, 'asset_type' | 'asset_id' | 'display_title'>,
): string {
  if (drop.display_title) return drop.display_title;
  return isCheckIn(drop) ? 'Check-in' : (NAMES[drop.asset_type] ?? 'Piece');
}

/** START-SELF: what one client has of their package. */
export interface GivenPieces {
  /** Delivered. */
  given: number;
  /** Waits for its day, or for the next minute. */
  coming: number;
  /** Names of the pieces that failed for good; the coach was told of each. */
  failed: string[];
  /** Names of the pieces the welcome package left out, because the client already had one running. */
  left_out: string[];
}

/** One read for a page of purchases. A purchase without a piece counts nothing. */
export async function givenPieces(
  db: Pick<Prisma.TransactionClient, 'scheduledDrop'>,
  purchaseIds: string[],
): Promise<(purchaseId: string) => GivenPieces> {
  const drops = await db.scheduledDrop.findMany({
    where: {
      client_purchase_id: { in: purchaseIds },
      OR: [
        { status: { in: [...BUYER_VISIBLE_DROP_STATUSES, 'failed'] } },
        { status: 'skipped', failure_reason: RUNS_ALREADY },
      ],
    },
    select: {
      ...{ client_purchase_id: true, status: true },
      ...{ asset_type: true, asset_id: true, display_title: true },
    },
    orderBy: [{ asset_type: 'desc' }, { id: 'asc' }],
  });
  return (purchaseId) => {
    const own: GivenPieces = { given: 0, coming: 0, failed: [], left_out: [] };
    for (const drop of drops) {
      if (drop.client_purchase_id !== purchaseId) continue;
      if (drop.status === 'failed') own.failed.push(pieceName(drop));
      else if (drop.status === 'skipped') own.left_out.push(pieceName(drop));
      else own[buyerDropStatus(drop.status) === 'fired' ? 'given' : 'coming'] += 1;
    }
    return own;
  };
}
