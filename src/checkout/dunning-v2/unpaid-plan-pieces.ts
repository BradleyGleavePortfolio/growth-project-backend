import type { Prisma } from '@prisma/client';
import { packageProgramKey, resentProgramKey, SHIPPED_STATUSES } from '../../packages/drop-status';
import { isCoachAccountHoldReason } from './coach-account-hold';
import { isBillingPauseReason } from './dunning-cycle';
import { type AccessDb, effectiveLock } from './dunning-effective-access';
import { dunningV2LockoutAt } from './dunning-v2.cadence';
import { isDunningV2Enabled } from './dunning-v2.feature';

/**
 * UNPAID-PLAN-CLOSES-BE (owner #203-E232, #203-E233): the ONE rule for what an unpaid plan closes to its client. From
 * day 10 after a payment that failed, everything the plan gave is closed to the client, while a free package or
 * another plan goes on; the payment opens it again. It is asked at the moment of reading and no row of a piece is ever
 * written, so nothing has to be put back. What stays open in every case: a finished workout, what the client logged,
 * the finish of a workout already begun, the chat, a booked call and Learn. The coach's own pages do not ask it.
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
/** The same plan with what the coach's list says of it (UNPAID-CHOICE-BE). `ended`: it is over at Stripe. */
export interface ClosedPlan extends ClosedUnpaidPlan {
  client_id: string;
  /** Who sold it. */
  coach_id: string;
  amount_cents: number;
  currency: string;
  ended: boolean;
}

/** What is closed, by id: days of a workout, meal plan assignments and file grants; and whole programs by their key. */
export interface ClosedPieces {
  ids: string[];
  program_keys: string[];
}
export const NOTHING_CLOSED: ClosedPieces = { ids: [], program_keys: [] };

/** A cycle that may have closed its plan; the rest of the rule is asked of the row (closedUnpaidPlans). */
const MAY_BE_CLOSED = {
  resolved_at: null,
  OR: [{ status: 'active', locked_out_at: { not: null } }, { status: 'abandoned' }],
} satisfies Prisma.DunningStateWhereInput;

/**
 * The client's plans that are closed because nobody paid, the longest unpaid first: the client's payment failed (a
 * full refund, a dispute and a renewal that waits for the coach's own account are other cases), it was not paid since,
 * and the plan is locked, or ended on day 10 or later (its end never opens it again; one that ended earlier stays as it
 * is). A wholly locked client gets none: the lock page speaks there, and no page changes. One query on the client's own
 * purchases when no payment is missing. `now` in the past asks what was closed by then (a workout begun before it).
 */
export async function closedUnpaidPlans(
  db: AccessDb,
  clientId: string,
  now: Date = new Date(),
): Promise<ClosedUnpaidPlan[]> {
  const plans = await closedPlansWhere(db, { client_user_id: clientId }, now);
  if (plans.length === 0 || (await effectiveLock(db, clientId, now)).locked) return [];
  return plans;
}

/** The same question for any purchases, of a client who is wholly locked too. */
export async function closedPlansWhere(
  db: AccessDb,
  purchase: Prisma.ClientPurchaseWhereInput,
  now: Date = new Date(),
): Promise<ClosedPlan[]> {
  if (!isDunningV2Enabled()) return [];
  const cycles = await db.dunningState.findMany({
    where: { purchase, ...MAY_BE_CLOSED },
    orderBy: { entered_at: 'asc' },
    select: {
      ...{ purchase_id: true, entered_at: true, locked_out_at: true, abandoned_at: true },
      ...{ last_failure_reason: true, last_failed_amount_cents: true },
      purchase: {
        select: {
          ...{ client_user_id: true, coach_user_id: true, status: true },
          ...{ amount_cents: true, currency: true },
          package: { select: { name: true } },
        },
      },
    },
  });
  return cycles.flatMap((c): ClosedPlan[] => {
    const why = c.last_failure_reason;
    if (!c.entered_at || isBillingPauseReason(why) || isCoachAccountHoldReason(why)) return [];
    const closed_since = dunningV2LockoutAt(c.entered_at);
    // A lock older than day 10 of this failure is that of a full refund whose mark a late decline wrote over.
    const at = c.locked_out_at ?? c.abandoned_at;
    if (!at || at < closed_since || (c.locked_out_at ?? closed_since) > now) return [];
    const { purchase_id, entered_at, purchase: p } = c;
    return [
      {
        ...{ purchase_id, package_name: p.package.name, entered_at, closed_since },
        ...{ client_id: p.client_user_id, coach_id: p.coach_user_id },
        ...{ currency: p.currency, ended: p.status === 'canceled' },
        amount_cents: c.last_failed_amount_cents ?? p.amount_cents,
      },
    ];
  });
}

/**
 * The pieces of those plans. A row is closed when a delivered drop of a closed plan points at it and no delivered drop
 * of any other plan does: the same file can come from two plans and is one row. A row no drop points at was given by
 * hand and stays. A drop names only the first day of a program, so a program is closed by its delivery_key.
 */
export async function closedPieces(
  db: PiecesDb,
  clientId: string,
  now: Date = new Date(),
): Promise<ClosedPieces> {
  const closed = new Set((await closedUnpaidPlans(db, clientId, now)).map((p) => p.purchase_id));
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
  for (const d of drops)
    (closed.has(d.client_purchase_id) ? gone : kept).add(d.materialised_ref as string);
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

/** The same for several clients at once: one query finds who has such a cycle at all, and only they are read. */
export async function closedPiecesOf(
  db: PiecesDb,
  clientIds: readonly string[],
  now: Date = new Date(),
): Promise<ClosedPieces> {
  const all: ClosedPieces = { ids: [], program_keys: [] };
  if (!isDunningV2Enabled() || clientIds.length === 0) return all;
  const unpaid = await db.dunningState.findMany({
    where: { purchase: { client_user_id: { in: [...clientIds] } }, ...MAY_BE_CLOSED },
    select: { purchase: { select: { client_user_id: true } } },
  });
  for (const clientId of new Set(unpaid.map((c) => c.purchase.client_user_id))) {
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
