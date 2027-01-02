/**
 * COACH-REMOVES-ANY: the one way planned days leave a client's plan, and the
 * way back for a day the client finishes after it was taken off.
 *
 * The phone tells the server of a workout only at its finish, so a day can be
 * open here while the client trains it, or was finished without signal. The
 * removal therefore keeps what is needed to write each day back (ids, times and
 * numbers, no words) in the audit row it writes in the same transaction;
 * WorkoutBuilderService.completeAssignment reads it.
 */
import { Prisma } from '@prisma/client';
import { AuditAction, AuditService } from '../audit/audit.service';
import { welcomeFollowsInTx } from '../onboarding/kept-program';
import { hasEdits } from './plan-day-edits';
import { parseAssignmentRows } from './workout-builder.service';

const LOCK_NS_PROGRAM_ASSIGN = 0x4d574241; // 'MWBA': assign and removal, per (master, client)

export async function lockProgramForClient(
  tx: Prisma.TransactionClient,
  masterId: string,
  clientId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_PROGRAM_ASSIGN}::int4, hashtext(${`${masterId}:${clientId}`}))`;
}

/** What the audit row keeps of a removed day: enough to write it back when it is finished. */
const REMOVED_DAY = {
  id: true,
  workout_plan_id: true,
  assigned_by_coach_id: true,
  ai_draft_id: true,
  scheduled_for: true,
  scheduled_time: true,
  snapshot: { select: { exercises_json: true, coach_edits_json: true, source_version: true } },
  workout_plan: { select: { version: true, program: { select: { is_template: true } } } },
  // As ROMAN_APPLIED_PROPOSALS: a set count that was applied stands in the day's own copy alone.
  adjustment_proposals: {
    where: { status: { in: ['approved', 'edited'] } },
    select: { id: true },
    take: 1,
  },
} satisfies Prisma.ClientWorkoutAssignmentSelect;
type OpenDay = Prisma.ClientWorkoutAssignmentGetPayload<{ select: typeof REMOVED_DAY }>;
/** What the client had: the exercises of this version of the plan (null: of none), and `rows` where the plan may lose them. */
export interface KeptExercises {
  version: number | null;
  rows?: ReturnType<typeof rowsThatStood>;
}
type RemovedDay = Omit<
  OpenDay,
  'scheduled_for' | 'snapshot' | 'workout_plan' | 'adjustment_proposals'
> & { scheduled_for: string } & KeptExercises;

/** An open day: neither finished nor started. What a removal takes off, and what the read counts as left. */
export const OPEN = { completed_at: null, started_at: null } as const;
/** A client's own copy of a program, never a library program: for the removal and for the read. */
export const OWN_COPY = { is_template: false } as const;

export interface TakenOff {
  removed: number;
  kept: number;
}

/**
 * Takes every open day (neither finished nor started) of these program copies,
 * or of this list of days, off one client's plan. Only this client's rows; a
 * copy is archived unless another client has a day on it; a master never.
 * `asked`: the caller's key and target, so the same request again finds its
 * answer (findTakenOff). The caller holds lockProgramForClient.
 */
export async function takeOffPlan(
  tx: Prisma.TransactionClient,
  who: { actorId: string; tenantId: string; clientId: string },
  what: { programIds: string[] } | { workoutIds: string[] },
  asked: Prisma.InputJsonObject | null = null,
): Promise<TakenOff> {
  const { actorId, tenantId, clientId } = who;
  const copies = 'programIds' in what ? { id: { in: what.programIds }, ...OWN_COPY } : null;
  const mine: Prisma.ClientWorkoutAssignmentWhereInput = {
    client_id: clientId,
    ...('workoutIds' in what
      ? { id: { in: what.workoutIds } }
      : { workout_plan: { program: copies } }),
  };
  // A finish holds its row: either it is through before this lock, and the day is
  // kept, or it waits, finds no row and brings the day back from the audit row.
  await tx.$queryRaw`
    SELECT "id" FROM "ClientWorkoutAssignment"
    WHERE "client_id" = ${clientId} AND "completed_at" IS NULL AND "started_at" IS NULL
    ORDER BY "id" FOR UPDATE`;
  const days = await tx.clientWorkoutAssignment.findMany({
    where: { ...mine, ...OPEN },
    select: REMOVED_DAY,
  });
  if (days.length > 0)
    await welcomeFollowsInTx(tx, clientId, new Map(days.map((d) => [d.id, null])));
  await tx.clientWorkoutAssignment.deleteMany({ where: { id: { in: days.map((d) => d.id) } } });
  const removed = days.length;
  const kept = await tx.clientWorkoutAssignment.count({ where: mine });
  const onPlan = removed + kept > 0;
  if (copies) {
    const elsewhere = { some: { client_id: { not: clientId } } };
    await tx.workoutProgram.updateMany({
      where: {
        ...copies,
        plans: { none: { assignments: elsewhere } },
        // Without a day left only the copy itself says whose it is.
        ...(onPlan ? {} : { client_id: clientId }),
      },
      data: { archived_at: new Date() },
    });
  }
  if (!onPlan) return { removed, kept };
  // As AuditService.writeTx: a failed row rolls the removal back.
  await tx.auditLog.create({
    data: AuditService.buildRow({
      action: AuditAction.COACH_PLANNED_WORKOUTS_REMOVED,
      actorId,
      targetUserId: clientId,
      targetType: 'user',
      targetId: clientId,
      tenantCoachId: tenantId,
      metadata: {
        asked,
        removed,
        kept,
        days: days.map(({ snapshot, workout_plan, adjustment_proposals, ...d }) => ({
          ...{ ...d, scheduled_for: d.scheduled_for.toISOString() },
          ...keptExercises({ snapshot, workout_plan, adjustment_proposals }),
        })),
      },
    }),
  });
  return { removed, kept };
}

/**
 * A coach can edit a single workout or a library day at any time, also after the removal, so its exercises are always
 * kept. A client's own copy is theirs alone: while the plan is at the version of the day, the version is enough.
 */
function keptExercises(
  day: Pick<OpenDay, 'snapshot' | 'workout_plan' | 'adjustment_proposals'>,
): KeptExercises {
  const { snapshot, workout_plan: plan } = day;
  if (!snapshot) return { version: plan.version };
  const changed = hasEdits(snapshot.coach_edits_json) || day.adjustment_proposals.length > 0;
  const version = changed ? null : snapshot.source_version;
  if (version === plan.version && plan.program?.is_template === false) return { version };
  return { version, rows: rowsThatStood(snapshot.exercises_json) };
}

/** Whether the plan as it is now (null: gone) still has the exercises the client had; if not, only `rows` tells them. */
export const isStillThePlan = (day: KeptExercises, plan: { version: number } | null): boolean =>
  plan !== null && day.version === plan.version;

const rowsThatStood = (stored: Prisma.JsonValue) =>
  parseAssignmentRows(stored).map(({ notes: _n, alternative_external_ids: _a, ...row }) => row);

/** The numbers a removal answered when the same request (key and target) ran before. */
export async function findTakenOff(
  tx: Prisma.TransactionClient,
  actorId: string,
  clientId: string,
  asked: Prisma.InputJsonObject,
): Promise<TakenOff | null> {
  const row = await tx.auditLog.findFirst({
    where: {
      action: AuditAction.COACH_PLANNED_WORKOUTS_REMOVED,
      actor_id: actorId,
      target_user_id: clientId,
      metadata: { path: ['asked'], equals: asked },
    },
    select: { metadata: true },
  });
  if (!row) return null;
  const { removed, kept } = row.metadata as Prisma.JsonObject & TakenOff;
  return { removed, kept };
}

/** The days of this client that a coach took off, by their old ids; an id that no removal of theirs holds is left out. */
export async function findRemovedDays(
  db: Prisma.TransactionClient,
  clientId: string,
  ids: string[],
): Promise<RemovedDay[]> {
  if (ids.length === 0) return [];
  const removals = await db.auditLog.findMany({
    where: {
      action: AuditAction.COACH_PLANNED_WORKOUTS_REMOVED,
      target_user_id: clientId,
      OR: ids.map((id) => ({ metadata: { path: ['days'], array_contains: [{ id }] } })),
    },
    select: { metadata: true },
  });
  return removals
    .flatMap((row) => (row.metadata as Prisma.JsonObject & { days: RemovedDay[] }).days)
    .filter((day) => ids.includes(day.id));
}
