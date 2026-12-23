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
  snapshot: { select: { exercises_json: true, coach_edits_json: true } },
} as const satisfies Prisma.ClientWorkoutAssignmentSelect;
/** PLAN-DAYS: of the snapshot only `rows`, of a day a coach changed: they are no longer those of its plan. */
type RemovedDay = Omit<
  Prisma.ClientWorkoutAssignmentGetPayload<{ select: typeof REMOVED_DAY }>,
  'scheduled_for' | 'snapshot'
> & { scheduled_for: string; rows?: ReturnType<typeof rowsThatStood> };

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
        days: days.map(({ snapshot, ...d }) => ({
          ...{ ...d, scheduled_for: d.scheduled_for.toISOString() },
          ...(snapshot?.coach_edits_json ? { rows: rowsThatStood(snapshot.exercises_json) } : {}),
        })),
      },
    }),
  });
  return { removed, kept };
}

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

/** A day of this client that a coach took off, by its old id; null when no removal of theirs holds it. */
export async function findRemovedDay(
  db: Prisma.TransactionClient,
  clientId: string,
  assignmentId: string,
): Promise<RemovedDay | null> {
  const row = await db.auditLog.findFirst({
    where: {
      action: AuditAction.COACH_PLANNED_WORKOUTS_REMOVED,
      target_user_id: clientId,
      metadata: { path: ['days'], array_contains: [{ id: assignmentId }] },
    },
    select: { metadata: true },
  });
  if (!row) return null;
  const { days } = row.metadata as Prisma.JsonObject & { days: RemovedDay[] };
  return days.find((d) => d.id === assignmentId) ?? null;
}
