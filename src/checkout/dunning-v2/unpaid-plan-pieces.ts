// @ts-nocheck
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

/** What is closed, by id: days of a workout, meal plan assignments and file grants; and whole programs by their key. */
export interface ClosedPieces {
  ids: string[];
  program_keys: string[];
}
export const NOTHING_CLOSED: ClosedPieces = { ids: [], program_keys: [] };


const brk = (name: string) => process.env.BRK === name;
/** Test only: the reader that asks (the first frame of the source tree outside this file). */
const UNDONE: Record<string, [first: RegExp, all?: RegExp]> = {
  'reader: my workouts, the list': [/listMyAssignments/],
  'reader: my workouts, one': [/getMyAssignment/],
  'reader: give a workout by hand': [/workout-builder\.service\.ts(?!.*listMy)/, /^(?![\s\S]*(listMyAssignments|getMyAssignment))/],
  'reader: meal plan of today': [/getTodayForClient/],
  'reader: give a meal plan by hand': [/real-meal-plans\.service\.ts/, /^(?![\s\S]*getTodayForClient)/],
  'reader: meal plan, the old shape': [/meal-plans\/meal-plans\.service\.ts/],
  'reader: meal plan updated, the notice': [/meal-plan-notice\.ts/],
  'reader: the follows line': [/client-follows\.service\.ts/],
  'reader: a file': [/coach-media\.service\.ts/],
  'reader: an exercise video': [/exercise-catalog\.service\.ts/],
  'reader: the content list': [/checkout\.service\.ts/],
  'reader: the Home answer': [/dunning-v2\.service\.ts/],
  'reader: the workout reminder, its day': [/workout-reminder-due\.ts/],
  'reader: workout updated, the first question': [/workout-change-notice\.ts/, /^(?![\s\S]*workoutChangeStillDue)/],
  'reader: workout updated, asked again': [/workoutChangeStillDue/],
  'reader: Roman context': [/roman-client-context\.service\.ts/],
  'reader: Roman timeline': [/roman-timeline\.reader\.ts/],
  'reader: the coach side context': [/ai\/context\/client-context\.service\.ts/],
  'reader: the workout context': [/workout-context\.service\.ts/],
  'reader: the assistant context': [/client-ai-context\.service\.ts/],
  'reader: Copilot, sessions it may move': [/copilot-turn\.ts/],
  'reader: Copilot, the week': [/copilot\.service\.ts/],
  'reader: Roman adjusts': [/roman-adjust\.service\.ts/],
  'reader: a moved session, the edit': [/client-path-change\.materialiser\.ts/, /Materiali[sz]er\.edit/],
  'reader: a moved session, the approval': [/client-path-change\.materialiser\.ts/, /Materiali[sz]er\.moveSession/],
};
const undone = () => {
  const rule = UNDONE[process.env.BRK ?? ''];
  if (!rule) return false;
  Error.stackTraceLimit = 80;
  const stack = new Error().stack ?? '';
  const first = stack.split('\n').find((l) => l.includes('/src/') && !l.includes('unpaid-plan-pieces')) ?? '';
  return rule[0].test(first) && (!rule[1] || rule[1].test(stack));
};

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
 * purchases when no payment is missing.
 */
export async function closedUnpaidPlans(
  db: AccessDb,
  clientId: string,
  now: Date = new Date(),
): Promise<ClosedUnpaidPlan[]> {
  if (undone()) return [];
  if (!brk('switch') && !isDunningV2Enabled()) return [];
  const cycles = await db.dunningState.findMany({
    where: {
      purchase: { client_user_id: clientId },
      ...MAY_BE_CLOSED,
      ...(brk('1b') && { resolved_at: undefined }),
      ...(brk('1c active') && { OR: [{ status: 'abandoned' }] }),
      ...(brk('1c ended') && { OR: [{ status: 'active', locked_out_at: { not: null } }] }),
    },
    orderBy: { entered_at: 'asc' },
    select: {
      ...{ purchase_id: true, entered_at: true, locked_out_at: true, abandoned_at: true },
      ...{ last_failure_reason: true, status: true },
      purchase: { select: { package: { select: { name: true } } } },
    },
  });
  const plans = cycles.flatMap((c): ClosedUnpaidPlan[] => {
    const why = c.last_failure_reason;
    if (!c.entered_at) return [];
    if (!brk('1a') && isBillingPauseReason(why)) return [];
    if (!brk('1a hold') && isCoachAccountHoldReason(why)) return [];
    const closed_since = dunningV2LockoutAt(c.entered_at);
    if (brk('1c lock kept') && c.status === 'abandoned') c.locked_out_at = null;
    if (brk('1c day of the end')) c.abandoned_at = null;
    if (brk('1c before day 10') && c.abandoned_at) c.abandoned_at = closed_since;
    if (!c.locked_out_at && !(c.abandoned_at && c.abandoned_at >= closed_since)) return [];
    const { purchase_id, entered_at, purchase } = c;
    return [{ purchase_id, package_name: purchase.package.name, entered_at, closed_since }];
  });
  if (plans.length === 0) return [];
  if (!brk('1d') && (await effectiveLock(db, clientId, now)).locked) return [];
  return plans;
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
  if (undone()) return NOTHING_CLOSED;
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
    ids: [...gone].filter((id) => brk('2 no other plan') || !kept.has(id)),
    program_keys: drops
      .filter((d) => !brk('2 all days of a program'))
      .filter((d) => closed.has(d.client_purchase_id) && d.asset_type === 'workout_program')
      .map((d) =>
        d.push_seq > 0 && !brk('2 a second sending')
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
  if (undone()) return all;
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
    OR: [...(brk('2 a program without a key') ? [] : [{ delivery_key: null }]), { delivery_key: { notIn: program_keys } }],
  };
  const open: Prisma.ClientWorkoutAssignmentWhereInput = {
    id: { notIn: ids },
    workout_plan: { OR: [...(brk('2 a workout without a program') ? [] : [{ program_id: null }]), { program }] },
  };
  return { AND: [{ OR: [...(brk('4 finished') ? [] : [{ completed_at: { not: null } }]), open] }] };
}

/** The same for rows of one id each, a meal plan assignment: {} when nothing is closed. */
export const notClosed = (ids: readonly string[]) =>
  ids.length > 0 ? { NOT: { id: { in: [...ids] } } } : {};
