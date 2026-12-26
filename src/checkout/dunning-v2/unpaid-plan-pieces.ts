// @ts-nocheck
import type { Prisma } from '@prisma/client';
import { packageProgramKey, resentProgramKey, SHIPPED_STATUSES } from '../../packages/drop-status';
import { isCoachAccountHoldReason } from './coach-account-hold';
import { FULL_REFUND_PAUSE_REASON, isBillingPauseReason } from './dunning-cycle';
import { type AccessDb, effectiveLock } from './dunning-effective-access';
import { dunningV2LockoutAt } from './dunning-v2.cadence';
import { isDunningV2Enabled } from './dunning-v2.feature';

/**
 * UNPAID-PLAN-CLOSES-BE (owner #203-E232, #203-E233): the ONE rule for what an unpaid plan closes to its client. From
 * day 10 after a payment that failed, everything the plan gave is closed to the client, while a free package or
 * another plan goes on; the payment opens it again. It is asked at the moment of reading and no row of a piece is ever
 * written, so nothing has to be put back. What stays open in every case: a finished workout, what the client logged,
 * the finish of a workout already begun, the chat, a booked call and Learn. The coach's own pages do not ask it.
 * REFUND-KEEPS-FILES-BE (owner #162-2, #203-D132, #203-E224): a renewing plan refunded in full closes the same from the
 * refund on, but for its files: what was delivered stays open. The two kinds of plan are never named as one another.
 * The push worker loads this file, so it takes no service but as a type.
 */
export type PiecesDb = AccessDb & Pick<Prisma.TransactionClient, 'scheduledDrop'>;

export interface ClosedUnpaidPlan {
  purchase_id: string;
  package_name: string;
  /** The first failed payment of the cycle (day 0). */
  entered_at: Date;
  /** Day 10. */
  closed_since: Date;
}

/** What is closed, by id: days of a workout, meal plan assignments and file grants; and whole programs by their key. */
export interface ClosedPieces {
  ids: string[];
  program_keys: string[];
}
export const NOTHING_CLOSED: ClosedPieces = { ids: [], program_keys: [] };

/** A cycle that may have closed its plan; the rest of the rule is asked of the row (closedUnpaidPlans). */
const brk = (name: string) => process.env.BRK === name;
const mayBeClosed = () => ({
  resolved_at: null,
  OR: [{ status: 'active', locked_out_at: { not: null } }, { status: 'abandoned' }],
  ...(brk('unpaid: never a refunded plan') ? {} : { NOT: { purchase: { status: 'refunded' } } }),
});

/**
 * Refunded in full: the status says it. A plan that ended after its refund says "canceled", and keeps the refund's mark
 * until the coach starts the plan again.
 */
const refundedInFull = () => brk('refunded in full') ? {} : ({
  OR: [
    ...(brk('refunded: the status') ? [] : [{ status: 'refunded' }]),
    ...(brk('refunded: the mark') ? [] : [{ dunning: { is: { last_failure_reason: FULL_REFUND_PAUSE_REASON, ...(brk('refunded: the mark, until the restart') ? {} : { resolved_at: null }) } } }]),
  ],
});

const renewingRefunded = () => ({ ...(brk('plans: renewing only') ? {} : { billing_type: 'recurring' }), ...refundedInFull() });

/** The pieces that are a file of the client's own (ClientAssetGrant): a full refund leaves them open. */
const FILES: readonly string[] = ['pdf', 'video'];

/**
 * The client's plans that are closed because nobody paid, the longest unpaid first: the client's payment failed (a
 * full refund, a dispute and a renewal that waits for the coach's own account are other cases), it was not paid since,
 * and the plan is locked, or ended on day 10 or later (its end never opens it again; one that ended earlier stays as it
 * is). A wholly locked client gets none: the lock page speaks there, and no page changes. One query on the client's own
 * purchases when no payment is missing.
 */
export async function closedUnpaidPlans(
  db: AccessDb,
  clientId: string,
  now: Date = new Date(),
): Promise<ClosedUnpaidPlan[]> {
  if (!isDunningV2Enabled()) return [];
  const cycles = await db.dunningState.findMany({
    where: { purchase: { client_user_id: clientId }, ...mayBeClosed() },
    orderBy: { entered_at: 'asc' },
    select: {
      ...{ purchase_id: true, entered_at: true, locked_out_at: true, abandoned_at: true },
      last_failure_reason: true,
      purchase: { select: { package: { select: { name: true } } } },
    },
  });
  const plans = cycles.flatMap((c): ClosedUnpaidPlan[] => {
    const why = c.last_failure_reason;
    if (!c.entered_at || isBillingPauseReason(why) || isCoachAccountHoldReason(why)) return [];
    const closed_since = dunningV2LockoutAt(c.entered_at);
    if (!c.locked_out_at && !(c.abandoned_at && c.abandoned_at >= closed_since)) return [];
    const { purchase_id, entered_at, purchase } = c;
    return [{ purchase_id, package_name: purchase.package.name, entered_at, closed_since }];
  });
  if (plans.length === 0 || (await effectiveLock(db, clientId, now)).locked) return [];
  return plans;
}

/** Who of these clients has a plan of either kind at all: one query, and the only one when nobody has. */
async function mayHaveClosed(db: AccessDb, clientIds: readonly string[]): Promise<Set<string>> {
  if (!brk('the switch') && !isDunningV2Enabled() || clientIds.length === 0) return new Set();
  const plans = await db.clientPurchase.findMany({
    where: {
      ...(brk('first question: of these clients') ? {} : { client_user_id: { in: [...clientIds] } }),
      OR: [...(brk('first question: a refund') ? [] : [renewingRefunded()]), ...(brk('first question: a missing payment') ? [] : [{ dunning: { is: mayBeClosed() } }])],
    },
    select: { client_user_id: true },
  });
  return new Set(plans.map((p) => p.client_user_id));
}

/** The client's renewing plans refunded in full by `now`; none for a wholly locked client, as above. */
async function refundedPlans(db: AccessDb, clientId: string, now: Date): Promise<string[]> {
  const plans = await db.clientPurchase.findMany({
    where: { ...(brk('plans: of this client') ? {} : { client_user_id: clientId }), ...renewingRefunded() },
    select: { id: true, dunning: { select: { entered_at: true } } },
  });
  const since = plans.filter((p) => brk('plans: refunded by then') || !(p.dunning?.entered_at && p.dunning.entered_at > now));
  if (since.length === 0 || !brk('plans: not for a wholly locked client') && (await effectiveLock(db, clientId, now)).locked) return [];
  return since.map((p) => p.id);
}

/**
 * The pieces of those plans. A row is closed when a delivered drop of a closed plan points at it and no delivered drop
 * of any other plan does: the same file can come from two plans and is one row. A row no drop points at was given by
 * hand and stays. A drop names only the first day of a program, so a program is closed by its delivery_key. A file of a
 * refunded plan is not closed, also when an unpaid plan gave it too.
 */
export async function closedPieces(
  db: PiecesDb,
  clientId: string,
  now: Date = new Date(),
): Promise<ClosedPieces> {
  if (brk('the first question, with the switch') ? !isDunningV2Enabled() : !brk('the first question') && (await mayHaveClosed(db, [clientId])).size === 0) return NOTHING_CLOSED;
  const refunded = new Set(await refundedPlans(db, clientId, now));
  const unpaid = await closedUnpaidPlans(db, clientId, now);
  const closed = new Set([...(brk('pieces: the refunded plans') ? [] : refunded), ...unpaid.map((p) => p.purchase_id)]);
  if (closed.size === 0) return NOTHING_CLOSED;
  const drops = await db.scheduledDrop.findMany({
    where: {
      client_purchase: { client_user_id: clientId },
      status: { in: [...SHIPPED_STATUSES] },
      materialised_ref: { not: null },
    },
    select: {
      ...{ id: true, client_purchase_id: true, content_id: true, push_seq: true },
      ...{ asset_type: true, materialised_ref: true },
    },
  });
  const [gone, kept] = [new Set<string>(), new Set<string>()];
  for (const d of drops) {
    const stays = !brk('pieces: its files stay') && refunded.has(d.client_purchase_id) && FILES.includes(d.asset_type);
    if (stays && brk('pieces: its file counts as kept')) continue;
    (closed.has(d.client_purchase_id) && !stays ? gone : kept).add(d.materialised_ref as string);
  }
  return {
    ids: [...gone].filter((id) => !kept.has(id)),
    program_keys: drops
      .filter((d) => closed.has(d.client_purchase_id) && d.asset_type === 'workout_program')
      .map((d) =>
        d.push_seq > 0
          ? resentProgramKey(d.id)
          : packageProgramKey(d.client_purchase_id, d.content_id),
      ),
  };
}

/**
 * REFUND-KEEPS-FILES-BE: true when this file is the client's own and a purchase of the client that was refunded in full,
 * renewing or paid once, delivered it. The lock guard asks it for the one route that opens a file.
 */
export async function refundKeepsFile(
  db: Pick<Prisma.TransactionClient, 'clientAssetGrant' | 'scheduledDrop'>,
  clientId: string,
  mediaAssetId: string,
): Promise<boolean> {
  const grant = await db.clientAssetGrant.findFirst({
    where: { ...(brk('file: the own grant') ? {} : { client_id: clientId }), ...(brk('file: this file') ? {} : { media_asset_id: mediaAssetId }), ...(brk('file: not taken away') ? {} : { revoked_at: null }) },
    select: { id: true },
  });
  if (!grant) return brk('file: a grant at all');
  const drop = await db.scheduledDrop.findFirst({
    where: {
      client_purchase: { ...(brk('file: a purchase of this client') ? {} : { client_user_id: clientId }), ...refundedInFull() },
      ...(brk('file: delivered') ? {} : { status: { in: [...SHIPPED_STATUSES] } }),
      ...(brk('file: the drop of this grant') ? {} : { materialised_ref: grant.id }),
    },
    select: { id: true },
  });
  return brk('file: a refunded drop at all') || drop != null;
}

/** The same for several clients at once: one query finds who has such a plan at all, and only they are read. */
export async function closedPiecesOf(
  db: PiecesDb,
  clientIds: readonly string[],
  now: Date = new Date(),
): Promise<ClosedPieces> {
  const all: ClosedPieces = { ids: [], program_keys: [] };
  for (const clientId of await mayHaveClosed(db, clientIds)) {
    const one = await closedPieces(db, clientId, now);
    all.ids.push(...one.ids);
    all.program_keys.push(...one.program_keys);
  }
  return all;
}

/**
 * The days of a workout a client is answered: finished, or not closed. Under AND, so it never meets an OR of the
 * caller; {} when nothing is closed, so the query is then the one it always was. A day without a program, and a
 * program no package delivered, are named by hand: SQL's NOT IN is not true for a missing value.
 */
export function openWorkoutsWhere({ ids, program_keys }: ClosedPieces): {
  AND?: Prisma.ClientWorkoutAssignmentWhereInput[];
} {
  if (ids.length === 0 && program_keys.length === 0) return {};
  const program: Prisma.WorkoutProgramWhereInput = {
    OR: [{ delivery_key: null }, { delivery_key: { notIn: program_keys } }],
  };
  const open: Prisma.ClientWorkoutAssignmentWhereInput = {
    id: { notIn: ids },
    workout_plan: { OR: [{ program_id: null }, { program }] },
  };
  return { AND: [{ OR: [{ completed_at: { not: null } }, open] }] };
}

/** The same for rows of one id each, a meal plan assignment: {} when nothing is closed. */
export const notClosed = (ids: readonly string[]) =>
  ids.length > 0 ? { NOT: { id: { in: [...ids] } } } : {};
