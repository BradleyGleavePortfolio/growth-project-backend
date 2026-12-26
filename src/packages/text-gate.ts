// PACKAGE-DAYS-BE: the gate before a message or a check-in of a package leaves. One function for each step, and
// every step looks at texts only: any other piece passes untouched.
import { ForbiddenException, NotFoundException } from '@nestjs/common';
import type { ClientPurchase, Prisma, ScheduledDrop } from '@prisma/client';
import type { PrismaService } from '../prisma.service';
import { SubCoachOutOfScopeError } from './asset-resolvers/assignable-asset-resolver.errors';
import { sendsAnyway } from './check-in-asks';
import {
  clientClock,
  hasDay,
  isCheckIn,
  isText,
  localDate,
  plannedMoment,
  planOf,
} from './drip-fire-at';

/** Later than this it is left out, never sent: what fell into a payment lock is not made up. */
const LATE_MS = 12 * 3600 * 1000;

/** Both dates count: a row can be written for a moment that has passed, and is new all the same. */
const isLate = (row: ScheduledDrop, now: Date) =>
  now.getTime() - Math.max(row.fire_at?.getTime() ?? 0, row.created_at.getTime()) > LATE_MS;

/**
 * Inside a purchase or a push only a "Right away" message is sent. Every other text, and one that is late, stays due:
 * the dispatcher takes it within a minute, through the steps below.
 */
export function leftToDispatcher(row: ScheduledDrop, now: Date): boolean {
  if (!isText(row)) return false;
  return hasDay(row.cadence_kind) || isCheckIn(row) || isLate(row, now);
}

/**
 * Before the take: true when the row's hour has not come where the client is now (they flew west, or gave their zone
 * after the purchase). It then moves to that hour, still waiting, with no attempt spent. The update names the hour it
 * read, so one server does it once. A row planned on the client's own zone moves only by that zone: when it cannot be
 * read, the row goes out at the hour it was planned for.
 */
export async function heldForHour(
  prisma: PrismaService,
  row: ScheduledDrop,
  now: Date,
): Promise<boolean> {
  const plan = planOf(row.cadence_payload);
  if (!isText(row) || !plan) return false;
  const purchase = await prisma.clientPurchase.findUnique({
    where: { id: row.client_purchase_id },
    select: { client_user_id: true, coach_user_id: true },
  });
  if (!purchase) return false;
  const { zone, own } = await clientClock(prisma, purchase.client_user_id, purchase.coach_user_id);
  if (!own && !plan.early) return false;
  const hour = plannedMoment(row.cadence_payload, zone);
  if (!hour || hour <= now) return false;
  await prisma.scheduledDrop.updateMany({
    where: { id: row.id, status: 'pending', fire_at: row.fire_at },
    data: { fire_at: hour },
  });
  return true;
}

export type TextStop = { status: 'canceled' | 'skipped'; failure_reason: string };

/** After the take: why this text does not go out, or the row with the coach's words as they are now. */
export async function textToSend(
  prisma: PrismaService,
  row: ScheduledDrop,
  purchase: Pick<ClientPurchase, 'client_user_id' | 'coach_user_id' | 'status'>,
  now: Date,
): Promise<ScheduledDrop | TextStop> {
  if (!isText(row)) return row;
  const skipped = (failure_reason: string): TextStop => ({ status: 'skipped', failure_reason });
  const piece = await prisma.coachPackageContent.findUnique({
    where: { id: row.content_id },
    select: { removed_at: true, display_title: true, display_caption: true, cadence_payload: true },
  });
  if (piece?.removed_at) return { status: 'canceled', failure_reason: 'the coach removed it' };
  if (purchase.status === 'disputed') return skipped('the payment is in dispute');
  if (isLate(row, now)) return skipped('more than 12 hours late');
  if (
    isCheckIn(row) &&
    !sendsAnyway((piece ?? row).cadence_payload) &&
    (await checkedInToday(prisma, purchase, now))
  )
    return skipped('the client has checked in today');
  // A piece whose row is gone from the table: the client's own copy goes out.
  if (!piece) return row;
  return { ...row, display_title: piece.display_title, display_caption: piece.display_caption };
}

/** A check-in is kept by the client's own date, at midnight UTC. */
async function checkedInToday(
  prisma: PrismaService,
  {
    client_user_id: user_id,
    coach_user_id,
  }: Pick<ClientPurchase, 'client_user_id' | 'coach_user_id'>,
  now: Date,
) {
  const { zone } = await clientClock(prisma, user_id, coach_user_id);
  const date = new Date(localDate(now, zone));
  const where: Prisma.CheckInWhereUniqueInput = { CheckIn_user_id_date_key: { user_id, date } };
  return (await prisma.checkIn.findUnique({ where, select: { id: true } })) !== null;
}

/** A block on either side: the chat refuses the message. */
export function isBlocked(row: { asset_type: string }, err: unknown): boolean {
  if (!isText(row) || !(err instanceof ForbiddenException)) return false;
  return (err.getResponse() as { error?: unknown }).error === 'BLOCKED';
}

/** The client has left this coach, or there is a block: nothing is sent, no second try, and the coach hears nothing. */
export function nobodyToSendTo(row: { asset_type: string }, err: unknown): boolean {
  if (!isText(row)) return false;
  const left = err instanceof SubCoachOutOfScopeError || err instanceof NotFoundException;
  return left || isBlocked(row, err);
}
