/**
 * COPY-WEEK-BE: a whole week of a master program is copied into other weeks in one step, and that step can be taken
 * back. Both halves run inside the caller's transaction, under the lock on the program's grid
 * (ProgramLibraryService.editGrid). The rows of a copied day are made here for one day and for a week alike.
 */
import { randomUUID } from 'crypto';
import { ConflictException } from '@nestjs/common';
import { Prisma, WorkoutPlanType } from '@prisma/client';
import { alternativesOf, planMetaJson, unitOf } from './plan-exercise-fields';
import { programDaysWhere } from './program-guards';

export const EXERCISES_IN_ORDER = {
  exercises: { where: { archived_at: null }, orderBy: { order: 'asc' } },
} satisfies Prisma.WorkoutPlanInclude;
type PlanWithExercises = Prisma.WorkoutPlanGetPayload<{ include: typeof EXERCISES_IN_ORDER }>;

/** What a day is filled with: nothing yet, or what another workout holds. */
export interface DaySource {
  /** null: the day is called after its place, "Week N, Day M". */
  name: string | null;
  type: WorkoutPlanType;
  duration: number | null;
  dayNote: string | null;
  sourcePlanId: string | null;
  exercises: ReturnType<typeof exerciseOf>[];
}

function exerciseOf(e: PlanWithExercises['exercises'][number]) {
  return {
    exercise_external_id: e.exercise_external_id,
    order: e.order,
    sets: e.sets,
    reps_or_duration_seconds: e.reps_or_duration_seconds,
    weight_lbs: e.weight_lbs ?? null,
    rest_seconds: e.rest_seconds ?? null,
    superset_group_id: e.superset_group_id ?? null,
    notes: e.notes ?? null,
    alternative_external_ids: alternativesOf(e),
    unit: unitOf(e),
  };
}

export function daySourceOf(plan: PlanWithExercises): DaySource {
  return {
    name: plan.name,
    type: plan.type,
    duration: plan.duration_estimate_minutes ?? null,
    dayNote: plan.day_note,
    sourcePlanId: plan.id,
    exercises: plan.exercises.map(exerciseOf),
  };
}

export interface DayWriter {
  id: string;
  tenantId: string;
  authorKind: string;
}

/** The rows of one new day of a program: the workout, its exercises and its first revision. */
export function dayPlanRows(
  by: DayWriter,
  programId: string,
  week: number,
  day: number,
  source: DaySource,
) {
  const planId = randomUUID();
  const revisionId = randomUUID();
  const groupRemap = new Map<string, string>();
  const rows = source.exercises.map((e) => {
    let g: string | null = null;
    if (e.superset_group_id) {
      g = groupRemap.get(e.superset_group_id) ?? `${planId}:${groupRemap.size}`;
      groupRemap.set(e.superset_group_id, g);
    }
    return { ...e, superset_group_id: g };
  });
  const planRow = {
    id: planId,
    coach_id: by.tenantId,
    name: source.name ?? `Week ${week + 1}, Day ${day + 1}`,
    type: source.type,
    duration_estimate_minutes: source.duration,
    day_note: source.dayNote,
    program_id: programId,
    week_index: week,
    day_index: day,
    is_template: true,
    version: 1,
    head_revision_id: revisionId,
    cloned_from_plan_id: source.sourcePlanId,
  };
  const revision = {
    id: revisionId,
    workout_plan_id: planId,
    revision_index: 0,
    exercises_json: JSON.parse(JSON.stringify(rows)) as Prisma.InputJsonValue,
    plan_meta_json: planMetaJson(planRow),
    author_id: by.id,
    author_kind: by.authorKind,
    cause: source.sourcePlanId ? 'clone' : 'initial',
  };
  return { planRow, exercises: rows.map((r) => ({ ...r, workout_plan_id: planId })), revision };
}

/** What the program's history keeps of a copy, so that it can be taken back. */
export interface WeekCopy {
  from: number;
  into: number[];
  made: string[];
  replaced: string[];
}

function refuse(code: string, message: string): never {
  throw new ConflictException({ code, message });
}

export interface EditedProgram {
  id: string;
  coach_id: string;
  weeks: number;
  version: number;
}
/** The name a day gets from its place, also typed without the comma; a copy of it is called after its own. */
const NAMED_BY_PLACE = /^Week \d+,? Day \d+$/;

/** Copies the week `from` into each week of `into`; days on which it rests are not touched. */
export async function writeWeekCopy(
  tx: Prisma.TransactionClient,
  by: DayWriter,
  program: EditedProgram,
  from: number,
  into: number[],
  ifFilled: 'replace' | 'keep',
): Promise<{ copy: WeekCopy; kept: number }> {
  const week = await tx.workoutPlan.findMany({
    where: { ...programDaysWhere(program), week_index: from },
    orderBy: { day_index: 'asc' },
    include: EXERCISES_IN_ORDER,
  });
  if (week.length === 0) refuse('copy_week_empty', 'This week has no workouts to copy.');
  const filled = await tx.workoutPlan.findMany({
    where: {
      ...programDaysWhere(program),
      week_index: { in: into },
      day_index: { in: week.map((d) => d.day_index ?? 0) },
    },
    select: { id: true, week_index: true, day_index: true },
  });
  const keep = new Set(
    ifFilled === 'keep' ? filled.map((d) => `${d.week_index}:${d.day_index}`) : [],
  );
  const days = week.map((d) => {
    const source = daySourceOf(d);
    if (NAMED_BY_PLACE.test(d.name)) source.name = null;
    return { day: d.day_index ?? 0, source };
  });
  const made = into.flatMap((w) =>
    days
      .filter(({ day }) => !keep.has(`${w}:${day}`))
      .map(({ day, source }) => dayPlanRows(by, program.id, w, day, source)),
  );
  if (made.length === 0) {
    refuse('copy_week_nothing', 'Every day is filled already, so nothing was copied.');
  }
  const replaced = ifFilled === 'replace' ? filled.map((d) => d.id) : [];
  // Both clocks of a made workout say the same until somebody writes it: undo asks for that.
  const at = new Date();
  if (replaced.length > 0) {
    await tx.workoutPlan.updateMany({
      where: { id: { in: replaced } },
      data: { archived_at: at },
    });
  }
  await tx.workoutPlan.createMany({
    data: made.map((m) => ({ ...m.planRow, created_at: at, updated_at: at })),
  });
  await tx.workoutPlanExercise.createMany({ data: made.flatMap((m) => m.exercises) });
  await tx.workoutPlanRevision.createMany({ data: made.map((m) => m.revision) });
  return { copy: { from, into, made: made.map((m) => m.planRow.id), replaced }, kept: keep.size };
}

/** Takes back the copy that made `version`, or refuses when anything of the program has changed since. */
export async function undoWeekCopy(
  tx: Prisma.TransactionClient,
  program: EditedProgram,
  version: number,
): Promise<void> {
  const newest = await tx.workoutProgramRevision.findFirst({
    where: { program_id: program.id },
    orderBy: { revision_index: 'desc' },
    select: { structure_json: true },
  });
  const { copy, days = [] } = (newest?.structure_json ?? {}) as {
    copy?: { made: string[]; replaced: string[] };
    days?: { plan_id: string }[];
  };
  const gone = () =>
    refuse(
      'copy_undo_gone',
      'The program was changed after the copy, so it cannot be undone in one step.',
    );
  if (!copy || program.version !== version) return gone();
  // The old route that archives one workout leaves no trace in the history, so the days are compared.
  const now = await tx.workoutPlan.findMany({
    where: programDaysWhere(program),
    select: { id: true },
  });
  const left = new Set(days.map((d) => d.plan_id));
  if (now.length !== left.size || now.some((d) => !left.has(d.id))) return gone();
  // Locks the made workouts nobody has written since. A save that is under way ends first and is seen here; one that
  // comes later waits, and is refused for an archived workout.
  const untouched = await tx.$queryRaw<{ id: string }[]>`
    SELECT "id" FROM "WorkoutPlan"
    WHERE "id" IN (${Prisma.join(copy.made)})
      AND "archived_at" IS NULL AND "version" = 1 AND "updated_at" = "created_at"
    FOR UPDATE`;
  if (untouched.length !== copy.made.length) return gone();
  // WORKOUT-GONE-BE: only days of this program and its coach, whatever the history names.
  const own = { program_id: program.id, coach_id: program.coach_id };
  const { count } = await tx.workoutPlan.updateMany({
    where: { id: { in: copy.made }, ...own },
    data: { archived_at: new Date() },
  });
  if (count !== copy.made.length) return gone();
  if (copy.replaced.length === 0) return;
  await tx.workoutPlan.updateMany({
    where: { id: { in: copy.replaced }, ...own },
    data: { archived_at: null },
  });
}
