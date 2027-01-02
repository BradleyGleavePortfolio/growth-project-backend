import type { ScheduledDrop } from '@prisma/client';
import { dayLabel } from '../notifications/local-time';
import { resolveRecipientTimeZone } from '../notifications/recipient-timezone';
import type { PrismaService } from '../prisma.service';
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

/** START-SELF: what one client has of their package, each piece by its name. */
export interface GivenPieces {
  /** Delivered: "program", or the coach's own title for it. */
  given: string[];
  /** Waits for its day, or for the next minute. One that was to come right away and comes later says its day. */
  coming: string[];
  /** Names of the pieces that failed for good; the coach was told of each. */
  failed: string[];
  /** Names of the pieces the welcome package left out, because the client already had one running. */
  left_out: string[];
}

/** One read for a page of purchases. A purchase without a piece names nothing. */
export async function givenPieces(
  db: PrismaService,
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
      ...{ id: true, client_purchase_id: true, status: true },
      ...{ asset_type: true, asset_id: true, display_title: true },
      ...{ cadence_kind: true, fire_at: true },
      client_purchase: { select: { client_user_id: true } },
    },
    orderBy: [{ asset_type: 'desc' }, { id: 'asc' }],
  });
  // The program of a coach who chose "Right away" follows the gentle one (welcomeAfterInTx): "Strong Start on Feb 2".
  const now = new Date();
  const on = new Map<string, string>();
  for (const { id, status, cadence_kind, fire_at, client_purchase } of drops) {
    if (cadence_kind !== 'immediate' || status !== 'pending' || !fire_at || fire_at <= now) continue;
    const zone = await resolveRecipientTimeZone(db, client_purchase.client_user_id);
    const day = dayLabel(fire_at, zone ?? 'America/Los_Angeles', now);
    if (day !== 'today') on.set(id, ` ${day}`);
  }
  return (purchaseId) => {
    const own: GivenPieces = { given: [], coming: [], failed: [], left_out: [] };
    for (const drop of drops) {
      if (drop.client_purchase_id !== purchaseId) continue;
      if (drop.status === 'failed') own.failed.push(pieceName(drop));
      else if (drop.status === 'skipped') own.left_out.push(pieceName(drop));
      else {
        const list = buyerDropStatus(drop.status) === 'fired' ? own.given : own.coming;
        list.push((drop.display_title ?? pieceName(drop).toLowerCase()) + (on.get(drop.id) ?? ''));
      }
    }
    return own;
  };
}
