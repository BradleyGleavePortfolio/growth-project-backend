import { BadRequestException, Injectable, NotFoundException } from '@nestjs/common';
import { PlanExerciseUnit, Prisma } from '@prisma/client';
import { PrismaService } from '../prisma.service';
import { PtmService } from '../ptm/ptm.service';
import { ClientAIContextService } from '../ai/client-ai-context.service';
import { summarizeExerciseSet } from '../roman/tools/roman-exercise-history';
import { visibleAssignmentExercises } from '../workout-builder/assignment-exercises';
import { readEdits } from '../workout-builder/plan-day-edits';
import { unitOf } from '../workout-builder/plan-exercise-fields';
import { findRemovedDays, isStillThePlan } from '../workout-builder/planned-workout-removal';
import { keepTrainedVersion } from '../workout-builder/trained-version';
import { romanAdjustedSets } from '../workout-builder/workout-builder.service';
import { setsOfSameExercise } from './same-exercise';
import {
  ExerciseHistoryQueryDto,
  CreateExerciseSetDto,
  CreateWorkoutDto,
  CreateRoutineDto,
  CreateRoutineExerciseDto,
  UpdateRoutineDto,
  UpdateWorkoutDto,
} from './workout.dto';

/** TRAIN-BE2: Your history lists at most this many sessions, newest first; Best ever and Since week 1 read them all. */
const HISTORY_SESSIONS = 100;

/**
 * WK-1-BE: the optional Idempotency-Key on POST /workouts. Same rule as
 * packages (IDEMPOTENCY_KEY_PATTERN): 8–128 letters, digits, dots, colons,
 * dashes, underscores. The phone's queue key `${userId}:${sessionStartMs}` fits.
 */
const WORKOUT_CLIENT_KEY_PATTERN = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * SET-ASKED-BE: what her plan asked for a set logged from a plan row. The reference and the ask
 * are stored together or not at all; the server copies the ask, the phone sends only the reference.
 */
type PlanRef = { plan_assignment_id: string; plan_order: number };
type PlanAsk = PlanRef & {
  asked_sets: number;
  asked_count: number;
  asked_unit: PlanExerciseUnit;
  asked_weight_lbs: number | null;
};
const ASSIGNMENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
/** What an ask is read from in a plan's live rows. */
const PLAN_ROWS = {
  exercises: {
    where: { archived_at: null },
    orderBy: { order: 'asc' },
    select: {
      order: true,
      sets: true,
      reps_or_duration_seconds: true,
      weight_lbs: true,
      unit: true,
    },
  },
} satisfies Prisma.WorkoutPlanSelect;
const refKey = (r: PlanRef) => `${r.plan_assignment_id}#${r.plan_order}`;
const isCount = (n: unknown): n is number =>
  typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;

/** The reference a set carries, or null when it is missing or malformed (then the set is saved with no ask). */
function planRefOf(
  e: Pick<CreateExerciseSetDto, 'plan_assignment_id' | 'plan_order'>,
): PlanRef | null {
  const { plan_assignment_id: id, plan_order: order } = e;
  if (typeof id !== 'string' || !ASSIGNMENT_ID_PATTERN.test(id) || !isCount(order)) return null;
  return { plan_assignment_id: id, plan_order: order };
}

/** The ask in one plan row she was shown (a snapshot row or a live plan row), or null when the row is unusable. */
function askOf(
  row: unknown,
  adjustedSets: number | undefined,
): Omit<PlanAsk, keyof PlanRef> | null {
  if (!row || typeof row !== 'object') return null;
  const r = row as { sets?: unknown; reps_or_duration_seconds?: unknown; weight_lbs?: unknown };
  const sets = adjustedSets ?? r.sets;
  if (!isCount(sets) || !isCount(r.reps_or_duration_seconds)) return null;
  const weight =
    typeof r.weight_lbs === 'number' && Number.isFinite(r.weight_lbs) ? r.weight_lbs : null;
  return {
    asked_sets: sets,
    asked_count: r.reps_or_duration_seconds,
    asked_unit: unitOf(row),
    asked_weight_lbs: weight,
  };
}

/** An ask already stored on a set (read before PUT /workouts/:id deletes and recreates the sets). */
function storedAskOf(s: {
  plan_assignment_id: string | null;
  plan_order: number | null;
  asked_sets: number | null;
  asked_count: number | null;
  asked_unit: PlanExerciseUnit | null;
  asked_weight_lbs: number | null;
}): PlanAsk | null {
  const { plan_assignment_id, plan_order, asked_sets, asked_count, asked_unit, asked_weight_lbs } =
    s;
  if (
    plan_assignment_id === null ||
    plan_order === null ||
    asked_sets === null ||
    asked_count === null ||
    asked_unit === null
  ) {
    return null;
  }
  return { plan_assignment_id, plan_order, asked_sets, asked_count, asked_unit, asked_weight_lbs };
}

type TopSet = { weight_lbs: number; reps: number };
const heavier = (a: TopSet, b: TopSet | null | undefined) =>
  !b || a.weight_lbs > b.weight_lbs || (a.weight_lbs === b.weight_lbs && a.reps > b.reps);

const HOUR_MS = 3_600_000;
/**
 * FREE-WORKOUT: the instant a workout of this day began, or null for one that cannot be: later than now, or not of that
 * day anywhere on earth (a day begins first at UTC+14 and ends last at UTC-12). So a workout that is moved to another
 * day, or written down for a missed one, does not show the hour of a day it is not on.
 */
function beganOn(day: Date, at: string | Date | null | undefined): Date | null {
  if (!at) return null;
  const began = new Date(at);
  const midnight = new Date(day).setUTCHours(0, 0, 0, 0);
  const ofTheDay =
    began.getTime() >= midnight - 14 * HOUR_MS && began.getTime() < midnight + 36 * HOUR_MS;
  return ofTheDay && began.getTime() <= Date.now() ? began : null;
}

const MEASURES = {
  exercise_name: true,
  notes: true,
  seconds_per_set: true,
  duration_seconds: true,
  distance_meters: true,
} satisfies Prisma.ExerciseSetSelect;
type Measured = Prisma.ExerciseSetGetPayload<{ select: typeof MEASURES }>;

/**
 * FREE-WORKOUT: the seconds, the time and the way of each of `exercises` on a PUT. A phone that does not know a field
 * leaves it out: the exercise keeps what is stored under its name, of several (laps) the one with its note, else the
 * first that is left; of the seconds of its sets no more than it has sets. Null takes them away.
 */
function keptMeasures(stored: Measured[], exercises: CreateExerciseSetDto[]) {
  const left = [...stored];
  const take = (e: CreateExerciseSetDto, byNote: boolean) => {
    const at = left.findIndex(
      (s) =>
        s.exercise_name === e.exercise_name && (!byNote || (s.notes ?? '') === (e.notes ?? '')),
    );
    return at < 0 ? undefined : left.splice(at, 1)[0];
  };
  const noted = exercises.map((e) => take(e, true));
  return exercises.map((e, i) => {
    const was = noted[i] ?? take(e, false);
    const { seconds_per_set, duration_seconds, distance_meters } = e;
    return {
      seconds_per_set:
        seconds_per_set === undefined
          ? was?.seconds_per_set.slice(0, e.sets_completed)
          : (seconds_per_set ?? undefined),
      duration_seconds: duration_seconds === undefined ? was?.duration_seconds : duration_seconds,
      distance_meters: distance_meters === undefined ? was?.distance_meters : distance_meters,
    };
  });
}

@Injectable()
export class WorkoutService {
  constructor(
    private prisma: PrismaService,
    private ptm: PtmService,
    // M2 — bust the AI context cache after workout writes.
    private aiContext: ClientAIContextService,
  ) {}

  async createWorkout(
    userId: string,
    data: CreateWorkoutDto,
    clientKey?: string,
    onResend?: () => void,
  ) {
    // WK-1-BE: a resend after a lost answer carries the same key and gets the
    // stored workout back (same shape, nothing created, no second signal).
    // `onResend` runs on that stored answer, so the controller keeps the
    // request's global Roman context bust off (keepRomanContextFor).
    // No key (or a blank header) is exactly the pre-WK-1 path.
    const key = clientKey?.trim() || undefined;
    if (key !== undefined && !WORKOUT_CLIENT_KEY_PATTERN.test(key)) {
      throw new BadRequestException({
        error: 'IDEMPOTENCY_KEY_INVALID',
        message: 'Idempotency-Key must be 8-128 characters of A-Z a-z 0-9 . _ : -',
      });
    }
    if (key !== undefined) {
      const stored = await this.findByClientKey(userId, key);
      if (stored) {
        onResend?.();
        return stored;
      }
    }
    // Explicit field mapping — previously `...sessionData` spread the body into
    // Prisma, which (combined with `@Body() body: any` on the controller) would
    // let a client set `user_id`, `id`, etc. See audit C4/H10.
    // SET-ASKED-BE: what her plan asked for each set logged from a plan row (one read, none without a reference).
    const asked = await this.plannedAsks(this.prisma, userId, data.exercises);
    const date = data.date ? new Date(data.date) : new Date();
    let created;
    try {
      created = await this.prisma.workoutSession.create({
        data: {
          ...(key !== undefined ? { client_key: key } : {}),
          user_id: userId,
          date,
          started_at: beganOn(date, data.started_at),
          workout_name: data.workout_name,
          workout_type: data.workout_type,
          duration_minutes: data.duration_minutes,
          intensity: data.intensity ?? 'moderate',
          notes: data.notes,
          exercises: data.exercises
            ? {
                create: data.exercises.map((e, i) => ({
                  exercise_name: e.exercise_name,
                  muscle_group: e.muscle_group,
                  sets_completed: e.sets_completed,
                  reps_per_set: e.reps_per_set,
                  weight_per_set: e.weight_per_set,
                  seconds_per_set: e.seconds_per_set ?? undefined,
                  duration_seconds: e.duration_seconds,
                  distance_meters: e.distance_meters,
                  rpe: e.rpe,
                  notes: e.notes,
                  video_url: e.video_url,
                  exercise_external_id: e.exercise_external_id,
                  ...(asked[i] ?? {}),
                })),
              }
            : undefined,
        },
        include: { exercises: true },
      });
    } catch (err) {
      // Two sends of one key raced past the lookup: the unique (user_id,
      // client_key) index kept one; answer with it.
      if (
        key !== undefined &&
        err instanceof Prisma.PrismaClientKnownRequestError &&
        err.code === 'P2002'
      ) {
        const stored = await this.findByClientKey(userId, key);
        if (stored) {
          onResend?.();
          return stored;
        }
      }
      throw err;
    }

    // Sum weight*reps across every set on every exercise. Mirrors the
    // per-muscle-group aggregation in getVolume but flattened to a single
    // number for the PTM signal.
    let totalVolume = 0;
    for (const ex of created.exercises) {
      const reps = ex.reps_per_set;
      const weights = ex.weight_per_set;
      for (let i = 0; i < weights.length; i++) {
        totalVolume += weights[i] * (reps[i] ?? 0);
      }
    }
    this.ptm.emit(userId, 'workout_logged', Math.round(totalVolume), {
      exercise_count: created.exercises.length,
      duration_min: created.duration_minutes,
    });
    await this.keepTrainedDays(userId, created.exercises);
    // M2 — bust AI context cache so next chat sees the new workout.
    this.aiContext.invalidateForUser(userId);

    return created;
  }

  private findByClientKey(userId: string, clientKey: string) {
    return this.prisma.workoutSession.findUnique({
      where: { user_id_client_key: { user_id: userId, client_key: clientKey } },
      include: { exercises: true },
    });
  }

  async getWorkouts(userId: string, limit = 10) {
    return this.prisma.workoutSession.findMany({
      where: { user_id: userId },
      include: { exercises: true },
      // FU-WORKLOG2-126: `date` is a calendar day, so two workouts on the
      // same day tied and came back in any order. The client's Recent
      // Workouts (and the "previous sets" hint) could show the morning
      // session above the one just finished. Newest saved first within a day.
      orderBy: [{ date: 'desc' }, { created_at: 'desc' }],
      take: limit,
    });
  }

  async getVolume(userId: string, period: 'week' | 'month' = 'week') {
    const start = new Date();
    if (period === 'week') start.setDate(start.getDate() - 7);
    else start.setMonth(start.getMonth() - 1);

    const sessions = await this.prisma.workoutSession.findMany({
      where: { user_id: userId, date: { gte: start } },
      include: { exercises: true },
    });

    // Group volume by muscle group: sets * reps * weight
    const volumeMap: Record<string, number> = {};
    sessions.forEach((s) => {
      s.exercises.forEach((e) => {
        const vol =
          e.sets_completed > 0
            ? e.weight_per_set.reduce((acc, w, i) => acc + w * (e.reps_per_set[i] || 0), 0)
            : 0;
        volumeMap[e.muscle_group] = (volumeMap[e.muscle_group] || 0) + vol;
      });
    });

    return Object.entries(volumeMap).map(([muscle_group, total_volume]) => ({
      muscle_group,
      total_volume: Math.round(total_volume),
      period,
    }));
  }

  /**
   * TRAIN-BE2 (Coach's page, plan C2): each time the caller logged one exercise, over all their
   * history, for the exercise detail's Best ever, Since week 1 and Your history. Sets logged under
   * the catalog id match by id; sets logged without one (before the column, or by an older app)
   * match by name, case-insensitive. EXERCISE-HISTORY-BE: when our own list holds the exercise, sets
   * saved under any other name or id of it count too (setsOfSameExercise). Each session carries every
   * coach comment on its workout, a former coach's included: history follows the client.
   */
  async getExerciseHistory(userId: string, q: ExerciseHistoryQueryDto) {
    const byName = { exercise_name: { equals: q.name ?? '', mode: 'insensitive' as const } };
    const legacy = q.name ? [{ exercise_external_id: null, ...byName }] : [];
    const match: Prisma.ExerciseSetWhereInput = q.exercise_id
      ? { OR: [{ exercise_external_id: q.exercise_id }, ...legacy] }
      : byName;
    const sameExercise = await setsOfSameExercise(this.prisma, userId, q);
    const comments = {
      orderBy: { created_at: 'asc' },
      select: { body: true, coach: { select: { name: true } } },
    } as const;
    const rows = await this.prisma.exerciseSet.findMany({
      where: { OR: [match, ...sameExercise], workout: { user_id: userId } },
      orderBy: [{ workout: { date: 'asc' } }, { workout: { created_at: 'asc' } }, { id: 'asc' }],
      select: {
        exercise_name: true,
        sets_completed: true,
        reps_per_set: true,
        weight_per_set: true,
        rpe: true,
        asked_unit: true,
        workout: { select: { id: true, date: true, comments } },
      },
    });
    const sessions = rows.map((r) => {
      const { exercise: _name, ...set } = summarizeExerciseSet(r);
      const coach_comments = r.workout.comments.map((c) => ({
        coach_name: c.coach.name,
        body: c.body,
      }));
      // EXERCISE-HISTORY-UNIT-BE: the unit stored for this row's counts ('reps' | 'seconds'), null when none was (never guessed).
      const unit = r.asked_unit ?? null;
      const top_set = set.top_set && { ...set.top_set, unit };
      return { workout_id: r.workout.id, ...set, top_set, unit, coach_comments };
    });
    type Session = (typeof sessions)[number];
    // Oldest first, so a tie keeps the day the best top set was first lifted.
    let best: Session | null = null;
    for (const s of sessions) if (s.top_set && heavier(s.top_set, best?.top_set)) best = s;
    const point = (s: Session | null | undefined) =>
      s ? { date: s.date, top_set: s.top_set } : null;
    const first = point(sessions[0]);
    return { best: point(best), first, sessions: sessions.reverse().slice(0, HISTORY_SESSIONS) };
  }

  // QA P0-W1. The workout instance had no edit/delete surface — a coach
  // or client could log a workout but never correct a mistyped set,
  // remove a duplicate-submission, or fix a wrong weight/reps. Both
  // endpoints are guarded by ownership against `WorkoutSession.user_id`
  // (the participating user); coach-edits-on-behalf-of-client is out of
  // scope here and ships separately.
  async updateWorkout(userId: string, id: string, data: UpdateWorkoutDto) {
    const existing = await this.prisma.workoutSession.findUnique({
      where: { id },
      select: {
        ...{ id: true, user_id: true, date: true, started_at: true },
        exercises: { select: MEASURES },
      },
    });
    if (!existing || existing.user_id !== userId) {
      throw new NotFoundException('Workout not found');
    }
    const date = data.date ? new Date(data.date) : undefined;
    const began = data.started_at === undefined ? existing.started_at : data.started_at;
    // Replace-all on `exercises` so the mobile client can send the
    // corrected canonical list without per-row id bookkeeping. Wrapped
    // in a single transaction so a partial failure cannot leave the
    // session half-rewritten.
    const updated = await this.prisma.$transaction(async (tx) => {
      await tx.workoutSession.update({
        where: { id },
        data: {
          date,
          started_at: beganOn(date ?? existing.date, began),
          workout_name: data.workout_name,
          workout_type: data.workout_type,
          duration_minutes: data.duration_minutes,
          intensity: data.intensity,
          notes: data.notes,
        },
      });
      if (data.exercises) {
        // SET-ASKED-BE: a set sent again with the same plan row keeps the ask stored first (read
        // before the delete); a new reference copies a fresh ask; no reference stores none.
        const asked = await this.plannedAsks(tx, userId, data.exercises, id);
        const measures = keptMeasures(existing.exercises, data.exercises);
        await tx.exerciseSet.deleteMany({ where: { workout_id: id } });
        if (data.exercises.length > 0) {
          await tx.exerciseSet.createMany({
            data: data.exercises.map((e, i) => ({
              workout_id: id,
              exercise_name: e.exercise_name,
              muscle_group: e.muscle_group,
              sets_completed: e.sets_completed,
              reps_per_set: e.reps_per_set,
              weight_per_set: e.weight_per_set,
              ...measures[i],
              rpe: e.rpe,
              notes: e.notes,
              video_url: e.video_url,
              exercise_external_id: e.exercise_external_id,
              ...(asked[i] ?? {}),
            })),
          });
        }
      }
      return tx.workoutSession.findUnique({
        where: { id },
        include: { exercises: true },
      });
    });
    await this.keepTrainedDays(userId, updated?.exercises);
    return updated;
  }

  /** PLAN-DAYS: a workout can arrive, or be corrected, after the finish of the day its sets name. */
  private async keepTrainedDays(
    userId: string,
    sets: ReadonlyArray<{ plan_assignment_id: string | null }> = [],
  ): Promise<void> {
    for (const day of new Set(sets.flatMap((s) => s.plan_assignment_id ?? []))) {
      await keepTrainedVersion(this.prisma, userId, day);
    }
  }

  /**
   * SET-ASKED-BE: the ask for each of `exercises` (null for a set with no usable reference), in
   * order. No reference anywhere: no read at all, exactly the path before SET-ASKED-BE. With
   * `workoutId` (PUT), an ask already stored for the same plan row is kept (first one wins). The
   * rest come from one read of her own assignments: the row she was shown at that order
   * (visibleAssignmentExercises: the frozen snapshot, else the live plan rows), its sets replaced
   * by a coach-approved Roman set count for that order as the phone shows it. PLAN-DAYS: a set of an
   * earlier version of the day finds its row there; an order is never used twice. A day a coach took
   * off (its sets come before the finish that brings it back) is asked as the client had it, one read
   * of the removals and one of the plans for all of them. Another member's assignment, one that is
   * gone, exercises that are not known any more, or an order with no row: no ask; the set is still saved.
   */
  private async plannedAsks(
    db: Prisma.TransactionClient,
    userId: string,
    exercises: CreateExerciseSetDto[] | undefined,
    workoutId?: string,
  ): Promise<Array<PlanAsk | null>> {
    const refs = (exercises ?? []).map(planRefOf);
    if (!refs.some((r) => r !== null)) return refs.map(() => null);
    const asks = new Map<string, PlanAsk>();
    if (workoutId !== undefined) {
      const stored = await db.exerciseSet.findMany({
        where: { workout_id: workoutId, plan_assignment_id: { not: null } },
        select: {
          plan_assignment_id: true,
          plan_order: true,
          asked_sets: true,
          asked_count: true,
          asked_unit: true,
          asked_weight_lbs: true,
        },
      });
      for (const s of stored) {
        const ask = storedAskOf(s);
        if (ask && !asks.has(refKey(ask))) asks.set(refKey(ask), ask);
      }
    }
    const fresh = refs.filter((r): r is PlanRef => r !== null && !asks.has(refKey(r)));
    const ids = [...new Set(fresh.map((r) => r.plan_assignment_id))];
    if (ids.length > 0) {
      const assignments = await db.clientWorkoutAssignment.findMany({
        where: { id: { in: ids }, client_id: userId },
        select: {
          id: true,
          snapshot: { select: { exercises_json: true, coach_edits_json: true } },
          workout_plan: { select: PLAN_ROWS },
          // As workout-builder's ROMAN_APPLIED_PROPOSALS: the decisions the phone lays over the day.
          adjustment_proposals: {
            where: { status: { in: ['approved', 'edited'] } },
            select: { applied_change: true, decided_at: true },
            orderBy: { decided_at: 'asc' },
          },
        },
      });
      const readAsks = (id: string, rows: unknown[], adjusted = new Map<number, number>()) => {
        for (const ref of fresh) {
          if (ref.plan_assignment_id !== id || asks.has(refKey(ref))) continue;
          const row = rows.find((x) => (x as { order?: unknown } | null)?.order === ref.plan_order);
          const ask = askOf(row, adjusted.get(ref.plan_order));
          if (ask) asks.set(refKey(ref), { ...ref, ...ask });
        }
      };
      for (const a of assignments) {
        const earlier = readEdits(a.snapshot?.coach_edits_json, a.id)?.versions ?? [];
        const rows = [visibleAssignmentExercises(a), ...earlier.map((v) => v.rows)].flat();
        const adjusted = new Map(
          romanAdjustedSets(a.adjustment_proposals).map((r) => [r.order, r.sets]),
        );
        readAsks(a.id, rows, adjusted);
      }
      const missing = ids.filter((id) => !assignments.some((a) => a.id === id));
      const removed = await findRemovedDays(db, userId, missing);
      if (removed.length > 0) {
        const plans = await db.workoutPlan.findMany({
          where: { id: { in: removed.map((day) => day.workout_plan_id) } },
          select: { id: true, version: true, ...PLAN_ROWS },
        });
        for (const day of removed) {
          const plan = plans.find((p) => p.id === day.workout_plan_id) ?? null;
          readAsks(day.id, (isStillThePlan(day, plan) ? plan?.exercises : day.rows) ?? []);
        }
      }
    }
    return refs.map((r) => (r ? (asks.get(refKey(r)) ?? null) : null));
  }

  async deleteWorkout(userId: string, id: string) {
    const existing = await this.prisma.workoutSession.findUnique({
      where: { id },
      select: { id: true, user_id: true },
    });
    if (!existing || existing.user_id !== userId) {
      throw new NotFoundException('Workout not found');
    }
    // Cascade is declared on ExerciseSet → WorkoutSession in schema, but
    // we delete the children explicitly so the audit log carries both
    // counts if/when that's added.
    await this.prisma.$transaction([
      this.prisma.exerciseSet.deleteMany({
        where: { workout_id: id },
      }),
      this.prisma.workoutSession.delete({ where: { id } }),
    ]);
    return { id, deleted: true };
  }

  async getRoutines(userId: string) {
    return this.prisma.workoutRoutine.findMany({
      where: { OR: [{ creator_id: userId }, { is_template: true }] },
      include: { exercises: { orderBy: { order_index: 'asc' } } },
    });
  }

  /**
   * EXID-BE (#189-D4 op 1): keeps a routine exercise's catalog_exercise_id only when it is the id of a
   * library row (ExerciseCatalogItem) that exists; any other id saves as null, so a stale id on a phone
   * never blocks the save. One read per save for the distinct ids sent; none when no id is sent.
   */
  private async libraryIdOf(exercises: CreateRoutineExerciseDto[] = []) {
    const sent = [
      ...new Set(exercises.map((e) => e.catalog_exercise_id).filter((id): id is string => !!id)),
    ];
    const rows = sent.length
      ? await this.prisma.exerciseCatalogItem.findMany({
          where: { id: { in: sent } },
          select: { id: true },
        })
      : [];
    const known = new Set(rows.map((r) => r.id));
    return (id?: string | null) => (id && known.has(id) ? id : null);
  }

  async createRoutine(userId: string, data: CreateRoutineDto) {
    const libraryId = await this.libraryIdOf(data.exercises);
    // Explicit field mapping — previously `...routineData` spread the body into
    // Prisma. creator_id is ALWAYS userId; `is_template` is deliberately NOT
    // exposed in the DTO (would let a client publish routines to every user).
    return this.prisma.workoutRoutine.create({
      data: {
        creator_id: userId,
        name: data.name,
        description: data.description,
        exercises: data.exercises
          ? {
              create: data.exercises.map((e) => ({
                exercise_name: e.exercise_name,
                muscle_group: e.muscle_group,
                default_sets: e.default_sets,
                default_reps: e.default_reps,
                default_rest_seconds: e.default_rest_seconds ?? 90,
                video_url: e.video_url,
                order_index: e.order_index,
                catalog_exercise_id: libraryId(e.catalog_exercise_id),
              })),
            }
          : undefined,
      },
      include: { exercises: true },
    });
  }

  async updateRoutine(userId: string, id: string, data: UpdateRoutineDto) {
    const routine = await this.prisma.workoutRoutine.findUnique({ where: { id } });
    if (!routine || routine.creator_id !== userId) throw new NotFoundException('Routine not found');
    const libraryId = await this.libraryIdOf(data.exercises);
    // UX-WORKOUT-124: `exercises` (when sent) replaces the routine's list in
    // the same transaction as the name change, so an edit never leaves the
    // routine half-written.
    return this.prisma.$transaction(async (tx) => {
      await tx.workoutRoutine.update({
        where: { id },
        data: {
          name: data.name,
          description: data.description,
        },
      });
      if (data.exercises) {
        await tx.routineExercise.deleteMany({ where: { routine_id: id } });
        if (data.exercises.length > 0) {
          await tx.routineExercise.createMany({
            data: data.exercises.map((e) => ({
              routine_id: id,
              exercise_name: e.exercise_name,
              muscle_group: e.muscle_group,
              default_sets: e.default_sets,
              default_reps: e.default_reps,
              default_rest_seconds: e.default_rest_seconds ?? 90,
              video_url: e.video_url,
              order_index: e.order_index,
              catalog_exercise_id: libraryId(e.catalog_exercise_id),
            })),
          });
        }
      }
      return tx.workoutRoutine.findUnique({
        where: { id },
        include: { exercises: { orderBy: { order_index: 'asc' } } },
      });
    });
  }

  async deleteRoutine(userId: string, id: string) {
    const routine = await this.prisma.workoutRoutine.findUnique({ where: { id } });
    if (!routine || routine.creator_id !== userId) throw new NotFoundException('Routine not found');
    // RoutineExercise.routine_id is ON DELETE RESTRICT, so deleting a routine
    // that has exercises failed with a 500. Remove the children first.
    const [, deleted] = await this.prisma.$transaction([
      this.prisma.routineExercise.deleteMany({ where: { routine_id: id } }),
      this.prisma.workoutRoutine.delete({ where: { id } }),
    ]);
    return deleted;
  }
}
