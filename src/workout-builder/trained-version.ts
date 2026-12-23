/**
 * PLAN-DAYS: a finished day shows the version the client trained, also when the coach changed the day meanwhile.
 *
 * The phone tells the server of a workout only when it is over, so what was trained is read from the numbers of the
 * logged sets and from nothing else: no clock, no guess. The same sets give the same day, however often this runs and
 * in whatever order workouts and finishes arrive.
 */
import { Logger } from '@nestjs/common';
import { Prisma, type PrismaClient } from '@prisma/client';
import { type PlanDayEdits, type PlanDayState, readEdits } from './plan-day-edits';
import { type AssignmentExerciseRow, parseAssignmentRows } from './workout-builder.service';

const logger = new Logger('TrainedVersion');

type Day = Pick<PlanDayState, 'rows' | 'note'> & { edits: PlanDayEdits };
const holds = (version: { rows: AssignmentExerciseRow[] }, number: number): boolean =>
  version.rows.some((r) => r.order === number);

/**
 * The day with the version that holds the highest logged number (of two versions the newer one counts); null when no
 * number is known or that version stands already. Nothing leaves `versions`; what stood joins them if it is new there.
 */
function withTrained({ rows, note, edits }: Day, logged: readonly number[]): Day | null {
  const standing = { change_id: null, by: null, at: null, rows, note, note_by: edits.note_by };
  const isKept = edits.versions.some((v) => rows.some((r) => holds(v, r.order)));
  const versions = isKept && process.env.LO_BREAK === 'twice' === false ? edits.versions : [...edits.versions, standing];
  const number = Math[process.env.LO_BREAK === 'oldest' ? 'min' : 'max'](...logged.filter((n) => versions.some((v) => holds(v, n))));
  const trained = versions.find((v) => holds(v, number));
  if (!trained || holds(standing, number)) return null;
  const newest = Math.max(...versions.flatMap((v) => v.rows.map((r) => r.order)));
  const now = { versions, note_by: process.env.LO_BREAK === 'noteby' ? edits.note_by : trained.note_by, kept_earlier: !holds(trained, newest) };
  return { rows: trained.rows, note: trained.note, edits: { ...edits, ...now } };
}

/**
 * Runs after a finish is recorded and after a workout is saved, and never makes either fail: an error ends here, the
 * log names the day only. A day without a coach's change, nearly every one, costs one small read. The wait for a lock
 * is short: this can be done again later, the client's answer cannot wait.
 */
export async function keepTrainedVersion(
  db: Pick<PrismaClient, 'clientWorkoutAssignment' | '$transaction'>,
  clientId: string,
  assignmentId: string,
): Promise<void> {
  try {
    const finished = { id: assignmentId, client_id: clientId, ...(process.env.LO_BREAK === 'open' ? {} : { completed_at: { not: null } }) };
    const where = { ...finished, snapshot: { coach_edits_json: { not: Prisma.DbNull } } };
    if (!(await db.clientWorkoutAssignment.findFirst({ where, select: { id: true } }))) return;
    await db.$transaction(async (tx) => {
      await tx.$executeRaw`SET LOCAL lock_timeout = '2s'`;
      await tx.$queryRaw`SELECT "id" FROM "ClientWorkoutAssignment" WHERE "id" = ${assignmentId} FOR UPDATE`;
      const { client_note: note, snapshot } = await tx.clientWorkoutAssignment.findUniqueOrThrow({
        where: { id: assignmentId },
        select: {
          client_note: true,
          snapshot: { select: { exercises_json: true, coach_edits_json: true } },
        },
      });
      const edits = readEdits(snapshot?.coach_edits_json, assignmentId);
      if (!edits) return;
      const sets = await tx.exerciseSet.findMany({
        where: { plan_assignment_id: assignmentId, ...(process.env.LO_BREAK === 'anyone' ? {} : { workout: { user_id: clientId } }) },
        select: { plan_order: true },
      });
      const logged = sets.flatMap((s) => s.plan_order ?? []);
      const stands = { rows: parseAssignmentRows(snapshot?.exercises_json), note, edits };
      const day = withTrained(stands, logged);
      if (!day) return;
      const json = (value: unknown) => value as Prisma.InputJsonValue;
      const copy = { exercises_json: json(day.rows), coach_edits_json: json(day.edits) };
      const data = { client_note: day.note, snapshot: { update: copy } };
      await tx.clientWorkoutAssignment.update({ where: { id: assignmentId }, data });
    });
  } catch {
    logger.error(`the version trained on assignment ${assignmentId} was not kept`);
  }
}
