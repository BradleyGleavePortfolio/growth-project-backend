import type { Prisma } from '@prisma/client';
import { closedPieces, openWorkoutsWhere } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { planDay } from '../real-meal-plans/meal-plan-notice';

const DAY_MS = 86_400_000;
const dayOf = (moment: Date) => Math.floor(moment.getTime() / DAY_MS);

/** What the end of the consultation says of a program it gave itself, filled for one it did not. */
export interface KeptProgram {
  program_id: string;
  name: string;
  weeks: number;
  days_per_week: number;
  /** In the place of the three reasons of a starter program. */
  why: string[];
  /** No starter program, and nothing new to ring for. */
  key?: undefined;
  assignment_ids: [];
  first_plan_id: '';
}

/**
 * START-SELF (owner #GC-START, option 1): a client who ends the consultation with a program of a coach's package ahead
 * of them keeps that one, and the consultation gives no second. It counts from the first session day they have just
 * picked, when that is later and nobody has touched a day of it yet: not the client, and not the coach by hand. Null:
 * no such program, or one closed for want of payment; the consultation then gives its own, as before. Every reader of
 * a day reads `scheduled_for`; the gaps between the days stay.
 */
export async function keptProgramInTx(
  tx: Prisma.TransactionClient,
  clientId: string,
  startDate: string,
): Promise<KeptProgram | null> {
  const given = { client_id: clientId, delivery_key: { startsWith: 'pkg:' } };
  const ahead = {
    client_id: clientId,
    ...{ completed_at: null, skipped_at: null, scheduled_for: { gte: planDay() } },
    workout_plan: { program: given },
  };
  if (!(await tx.clientWorkoutAssignment.findFirst({ where: ahead, select: { id: true } })))
    return null;
  const next = await tx.clientWorkoutAssignment.findFirst({
    where: { ...ahead, ...openWorkoutsWhere(await closedPieces(tx, clientId)) },
    orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
    select: { workout_plan: { select: { program: true } } },
  });
  const program = next?.workout_plan.program;
  if (!program) return null;
  const days = await tx.clientWorkoutAssignment.findMany({
    where: { client_id: clientId, workout_plan: { program_id: program.id } },
    orderBy: { scheduled_for: 'asc' },
    select: {
      ...{ id: true, scheduled_for: true, started_at: true, completed_at: true, skipped_at: true },
      snapshot: { select: { coach_edits_json: true } },
    },
  });
  const later = dayOf(new Date(startDate)) - dayOf(days[0].scheduled_for);
  const touched = days.some(
    (d) => d.started_at || d.completed_at || d.skipped_at || d.snapshot?.coach_edits_json,
  );
  if (later > 0 && !touched) {
    await tx.$executeRaw`UPDATE "ClientWorkoutAssignment"
      SET "scheduled_for" = "scheduled_for" + make_interval(days => ${later}::int)
      WHERE "id" = ANY(${days.map((d) => d.id)})`;
  }
  const { id, name, weeks, days_per_week } = program;
  const why = ['Your coach chose this program for you.'];
  const nothingNew = { assignment_ids: [] as [], first_plan_id: '' as const };
  return { program_id: id, name, weeks, days_per_week, why, ...nothingNew };
}
