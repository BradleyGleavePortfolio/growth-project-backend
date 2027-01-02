import type { Prisma, ScheduledDrop } from '@prisma/client';
import { BUYER_VISIBLE_DROP_STATUSES, buyerDropStatus } from './drop-status';
import { isCheckIn } from './drip-fire-at';
import { RUNS_ALREADY, startOf } from './welcome-package';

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

/** START-SELF: what one client has of their package, each piece by its name. */
export interface GivenPieces {
  /** Delivered: "program", or the coach's own title for it. */
  given: string[];
  /** Waits for its day, or for the next minute; training in the calendar too that starts when another is over. */
  coming: string[];
  /** Names of the pieces that failed for good; the coach was told of each. */
  failed: string[];
  /** Names of the pieces the welcome package left out, because the client already had one running. */
  left_out: string[];
}

/** One read for a page of purchases. A purchase without a piece names nothing. */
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
      ...{ asset_type: true, asset_id: true, display_title: true, cadence_payload: true },
    },
    orderBy: [{ asset_type: 'desc' }, { id: 'asc' }],
  });
  const today = new Date().toISOString();
  return (purchaseId) => {
    const own: GivenPieces = { given: [], coming: [], failed: [], left_out: [] };
    for (const drop of drops) {
      if (drop.client_purchase_id !== purchaseId) continue;
      if (drop.status === 'failed') own.failed.push(pieceName(drop));
      else if (drop.status === 'skipped') own.left_out.push(pieceName(drop));
      else {
        const waits = (startOf(drop.cadence_payload) ?? '') > today;
        const list = buyerDropStatus(drop.status) === 'fired' && !waits ? own.given : own.coming;
        list.push(drop.display_title ?? pieceName(drop).toLowerCase());
      }
    }
    return own;
  };
}
