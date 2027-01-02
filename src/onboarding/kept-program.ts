import type { Prisma, ScheduledDrop } from '@prisma/client';
import { closedPieces, openWorkoutsWhere } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { planDay } from '../real-meal-plans/meal-plan-notice';
import { packageProgramKey } from '../packages/drop-status';
import {
  ownDays,
  type PlannedChanges,
  plusDays,
  startOf,
  trainingOver,
} from '../packages/welcome-package';
import { COACH_TOUCH, touchedByCoach } from '../workout-builder/plan-day-edits';
import { plannedDay, plannedMoment } from '../workout/planned-day';

const DAY_MS = 86_400_000;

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
  await startLaterInTx(
    tx,
    clientId,
    { workout_plan: { program_id: program.id } },
    new Date(startDate),
  );
  const { id, name, weeks, days_per_week } = program;
  const why = ['Your coach chose this program for you.'];
  const nothingNew = { assignment_ids: [] as [], first_plan_id: '' as const };
  return { program_id: id, name, weeks, days_per_week, why, ...nothingNew };
}

/**
 * Workouts that belong together start on the day `from`, when that is later than the first of them (or with `sooner`
 * any other day) and nobody has touched one: not the client, and not the coach by hand. The gaps stay. The days they
 * moved; 0 when they stay.
 * A package's day carries the minute it was given, so it is counted as the client reads it (plannedDay, in the zone of
 * the coach's plan days) and saved as the day alone (plannedMoment): an evening in America is the next day in UTC.
 */
async function startLaterInTx(
  tx: Prisma.TransactionClient,
  clientId: string,
  which: Prisma.ClientWorkoutAssignmentWhereInput,
  from: Date,
  sooner = false,
): Promise<number> {
  const days = await tx.clientWorkoutAssignment.findMany({
    where: { client_id: clientId, ...which },
    orderBy: { scheduled_for: 'asc' },
    select: {
      ...{ id: true, scheduled_for: true, started_at: true, completed_at: true, skipped_at: true },
      snapshot: { select: COACH_TOUCH },
    },
  });
  const touched = days.some(
    (d) => d.started_at || d.completed_at || d.skipped_at || touchedByCoach(d.snapshot),
  );
  const { dayOf } = await ownDays(tx, clientId);
  const on = (at: Date) => Date.parse(plannedDay(at, dayOf)) / DAY_MS;
  // With none given yet, what is to come is counted from today.
  const later = +from / DAY_MS - on(days[0]?.scheduled_for ?? new Date());
  if (touched || (later <= 0 && !sooner)) return 0;
  const dates = days.map((d) => {
    const day = new Date((on(d.scheduled_for) + later) * DAY_MS).toISOString().slice(0, 10);
    return { id: d.id, at: plannedMoment(day, dayOf) };
  });
  await tx.$executeRaw`UPDATE "ClientWorkoutAssignment" AS a SET "scheduled_for" = d."at"
    FROM jsonb_to_recordset(${JSON.stringify(dates)}::jsonb) AS d("id" text, "at" timestamp)
    WHERE a."id" = d."id"`;
  return later;
}

const welcomeTraining = (clientId: string) =>
  ({
    client_purchase: {
      client_user_id: clientId,
      grant_metadata: { path: ['welcome'], equals: true },
    },
    asset_type: { startsWith: 'workout' },
  }) satisfies Prisma.ScheduledDropWhereInput;

/** The workouts these pieces gave: a piece names the one it gave, or the first day of its program (as in closedPieces). */
function givenBy(pieces: ScheduledDrop[]) {
  const ids = pieces.flatMap((p) => p.materialised_ref ?? []);
  const keys = pieces.map((p) => packageProgramKey(p.client_purchase_id, p.content_id));
  return {
    OR: [{ id: { in: ids } }, { workout_plan: { program: { delivery_key: { in: keys } } } }],
  };
}

/**
 * START-SELF: a client with a yes among the health questions starts with the gentle program alone, as without the
 * coach's welcome package. The training of that package follows when the gentle one's `weeks` are over: what is in the
 * calendar already, and by as many days what is still to be given, but for a date of the coach's that is later anyway.
 * Once somebody has touched it, it stays where it is.
 */
export async function welcomeAfterInTx(
  tx: Prisma.TransactionClient,
  clientId: string,
  startDate: string,
  weeks: number,
): Promise<void> {
  const from = new Date(+new Date(startDate) + weeks * 7 * DAY_MS);
  const pieces = await tx.scheduledDrop.findMany({
    where: {
      ...welcomeTraining(clientId),
      NOT: { cadence_kind: 'fixed_calendar', fire_at: { gte: from } },
    },
  });
  if (pieces.length === 0) return;
  const later = await startLaterInTx(tx, clientId, givenBy(pieces), from);
  const coming = pieces.filter((p) => p.status === 'pending').map((p) => p.id);
  if (later > 0 && coming.length > 0)
    await tx.$executeRaw`UPDATE "ScheduledDrop"
      SET "fire_at" = "fire_at" + make_interval(days => ${later}::int)
      WHERE "id" = ANY(${coming})`;
}

/**
 * WELCOME-AFTER: the training of the welcome package that waits behind what ran at the joining (trainAfterRunning) goes
 * along when the coach takes that off or moves it: as many days sooner or later as it now ends, tomorrow when nothing
 * is left. To be asked before `changes` are written. It stays where it is once it has begun or somebody has touched
 * it, and when the change is to itself; after a yes among the health questions it never comes sooner.
 */
export async function welcomeFollowsInTx(
  tx: Prisma.TransactionClient,
  clientId: string,
  changes: PlannedChanges,
): Promise<void> {
  const all = await tx.scheduledDrop.findMany({
    where: welcomeTraining(clientId),
    orderBy: { created_at: 'desc' },
  });
  // The newest joining alone: what an earlier coach's package gave is training like any other.
  const pieces = all.filter(
    (p) => p.client_purchase_id === all[0].client_purchase_id && startOf(p.cadence_payload),
  );
  if (pieces.length === 0) return;
  const which = givenBy(pieces);
  const own = await tx.clientWorkoutAssignment.findMany({
    where: { client_id: clientId, ...which },
    select: { id: true, scheduled_for: true },
  });
  if (own.some((d) => changes.has(d.id))) return;
  const days = await ownDays(tx, clientId);
  const first = own.map((d) => plannedDay(d.scheduled_for, days.dayOf)).sort()[0];
  if (!first || first <= days.today) return;
  const without = own.map((d) => [d.id, null] as const);
  const before = await trainingOver(tx, clientId, days, new Map(without));
  if (!before) return;
  const after =
    (await trainingOver(tx, clientId, days, new Map([...changes, ...without]))) ?? days.tomorrow;
  const moved = plusDays(first, (Date.parse(after) - Date.parse(before)) / DAY_MS);
  const from = moved > days.today ? moved : days.tomorrow;
  if (from === first) return;
  const flagged = { client_id: clientId, screening_flagged_at: { not: null } };
  if (from < first && (await tx.clientOnboardingIntake.count({ where: flagged })) > 0) return;
  const by = await startLaterInTx(tx, clientId, which, new Date(from), true);
  for (const { id, status, fire_at, cadence_payload } of by === 0 ? [] : pieces) {
    const payload = cadence_payload as Prisma.JsonObject & { start: string };
    await tx.scheduledDrop.update({
      where: { id },
      data: {
        ...(status === 'pending' && fire_at && { fire_at: new Date(+fire_at + by * DAY_MS) }),
        cadence_payload: { ...payload, start: plusDays(payload.start, by) },
      },
    });
  }
}
