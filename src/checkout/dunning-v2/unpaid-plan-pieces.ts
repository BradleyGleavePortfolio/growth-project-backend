import type { Prisma } from '@prisma/client';
import type { GrantSource } from '../../invite-grant/invite-grant.service';
import { packageProgramKey, resentProgramKey, SHIPPED_STATUSES } from '../../packages/drop-status';
import { isCoachAccountHoldReason } from './coach-account-hold';
import { FULL_REFUND_PAUSE_REASON, isBillingPauseReason } from './dunning-cycle';
import { type AccessDb, effectiveLock, otherLiveAccessWhere } from './dunning-effective-access';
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

/** A cycle that may have closed its plan; the rest of the rule is asked of the row (closedPlansWhere). */
const MAY_BE_CLOSED = {
  resolved_at: null,
  OR: [{ status: 'active', locked_out_at: { not: null } }, { status: 'abandoned' }],
} satisfies Prisma.DunningStateWhereInput;

/**
 * Refunded in full: the status says it. A plan that ended after its refund says "canceled", and keeps the refund's mark
 * until the coach starts the plan again.
 */
const REFUNDED_IN_FULL = {
  OR: [
    { status: 'refunded' },
    { dunning: { is: { last_failure_reason: FULL_REFUND_PAUSE_REASON, resolved_at: null } } },
  ],
} satisfies Prisma.ClientPurchaseWhereInput;

const RENEWING_REFUNDED = { billing_type: 'recurring', ...REFUNDED_IN_FULL };

/** The pieces that are a file of the client's own (ClientAssetGrant): a full refund leaves them open. */
const FILES: readonly string[] = ['pdf', 'video'];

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
): Promise<ClosedPlan[]> {
  // Refunded in full after it had ended unpaid: to the client it is a refunded plan, not an unpaid one.
  const purchase = { client_user_id: clientId, status: { not: 'refunded' } };
  const plans = await closedPlansWhere(db, purchase, now);
  if (plans.length === 0 || (await effectiveLock(db, clientId, now)).locked) return [];
  return plans;
}

/** One plan that is over because nobody paid, as the client's own app is told of it. */
export interface EndedUnpaidPlan {
  purchase_id: string;
  plan_name: string;
  coach_name: string | null;
  amount_cents: number;
  currency: string;
  /** The first failed payment, ISO. */
  failed_at: string;
  /** ISO. */
  ended_at: string | null;
  /** The client's newest live package, if any. */
  kept_plan_name: string | null;
}

/** A checkout that never became a plan. */
const NEVER_BEGUN = ['pending', 'payment_failed', 'expired', 'incomplete_expired'];
const FREE_SOURCES: readonly (string | null)[] = [
  'invite_grant:free',
  'free_package_claim',
] satisfies GrantSource[];

/**
 * A closed plan (closedUnpaidPlans) that is over at Stripe: no card brings it back, so it is no state of the payment
 * any more, and the client would otherwise not be told why its content is gone. Null when there is none, when the client
 * ended it or moved to another coach, and once the client bought from that coach again or paid the old bill after all
 * (a charge of this plan since the failure; while the cycle ran it would have ended it). What is open does not change.
 */
export async function endedUnpaidPlan(
  db: AccessDb & Pick<Prisma.TransactionClient, 'chargeSettlement'>,
  clientId: string,
): Promise<EndedUnpaidPlan | null> {
  const ended = (await closedUnpaidPlans(db, clientId)).filter((p) => p.ended);
  if (ended.length === 0) return null;
  const all = await db.clientPurchase.findMany({
    where: { client_user_id: clientId, status: { notIn: NEVER_BEGUN } },
    select: {
      ...{ id: true, coach_user_id: true, source: true, created_at: true, canceled_at: true },
      ...{ moved_away_at: true, coach: { select: { name: true } } },
      dunning: { select: { client_canceled_at: true, abandoned_at: true } },
    },
  });
  for (const p of ended) {
    const row = all.find((a) => a.id === p.purchase_id);
    if (!row || row.moved_away_at || row.dunning?.client_canceled_at) continue;
    const again = all.some(
      (a) =>
        a.id !== p.purchase_id &&
        a.coach_user_id === p.coach_id &&
        a.created_at > p.closed_since &&
        !FREE_SOURCES.includes(a.source),
    );
    if (again) continue;
    const paid = await db.chargeSettlement.findFirst({
      where: { purchase_id: p.purchase_id, created_at: { gt: p.entered_at } },
      select: { id: true },
    });
    if (paid) continue;
    const kept = await db.clientPurchase.findFirst({
      where: otherLiveAccessWhere(clientId, p.purchase_id),
      orderBy: { created_at: 'desc' },
      select: { package: { select: { name: true } } },
    });
    return {
      ...{ purchase_id: p.purchase_id, plan_name: p.package_name, coach_name: row.coach.name },
      ...{ amount_cents: p.amount_cents, currency: p.currency },
      failed_at: p.entered_at.toISOString(),
      ended_at: (row.canceled_at ?? row.dunning?.abandoned_at)?.toISOString() ?? null,
      kept_plan_name: kept?.package.name ?? null,
    };
  }
  return null;
}

/**
 * The same question for any purchases, of a client who is wholly locked too. The coach's list asks it: a plan that ended
 * unpaid stays in it when it is refunded later, because only the choice or the payment ends the waiting.
 */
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
      ...{ status: true, last_failure_reason: true, last_failed_amount_cents: true },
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
        ...{ client_id: p.client_user_id, coach_id: p.coach_user_id, currency: p.currency },
        // The status of the purchase tells of a refund or a dispute that came after the end; the cycle keeps the end.
        ended: p.status === 'canceled' || c.status === 'abandoned',
        amount_cents: c.last_failed_amount_cents ?? p.amount_cents,
      },
    ];
  });
}

/** Who of these clients has a plan of either kind at all: one query, and the only one when nobody has. */
async function mayHaveClosed(db: AccessDb, clientIds: readonly string[]): Promise<Set<string>> {
  if (!isDunningV2Enabled() || clientIds.length === 0) return new Set();
  const plans = await db.clientPurchase.findMany({
    where: {
      client_user_id: { in: [...clientIds] },
      OR: [RENEWING_REFUNDED, { dunning: { is: MAY_BE_CLOSED } }],
    },
    select: { client_user_id: true },
  });
  return new Set(plans.map((p) => p.client_user_id));
}

/** The client's renewing plans refunded in full by `now`; none for a wholly locked client, as above. */
async function refundedPlans(db: AccessDb, clientId: string, now: Date): Promise<string[]> {
  const plans = await db.clientPurchase.findMany({
    where: { client_user_id: clientId, ...RENEWING_REFUNDED },
    select: { id: true, dunning: { select: { entered_at: true } } },
  });
  const since = plans.filter((p) => !(p.dunning?.entered_at && p.dunning.entered_at > now));
  if (since.length === 0 || (await effectiveLock(db, clientId, now)).locked) return [];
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
  if ((await mayHaveClosed(db, [clientId])).size === 0) return NOTHING_CLOSED;
  const refunded = new Set(await refundedPlans(db, clientId, now));
  const unpaid = await closedUnpaidPlans(db, clientId, now);
  const closed = new Set([...refunded, ...unpaid.map((p) => p.purchase_id)]);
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
    const stays = refunded.has(d.client_purchase_id) && FILES.includes(d.asset_type);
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
    where: { client_id: clientId, media_asset_id: mediaAssetId, revoked_at: null },
    select: { id: true },
  });
  if (!grant) return false;
  const drop = await db.scheduledDrop.findFirst({
    where: {
      client_purchase: { client_user_id: clientId, ...REFUNDED_IN_FULL },
      status: { in: [...SHIPPED_STATUSES] },
      materialised_ref: grant.id,
    },
    select: { id: true },
  });
  return drop != null;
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
