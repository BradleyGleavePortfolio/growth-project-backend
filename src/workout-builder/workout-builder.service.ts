/**
 * WorkoutBuilderService — CRUD for WorkoutPlan, WorkoutPlanExercise, and
 * ClientWorkoutAssignment.
 *
 * Tenancy / RBAC rules:
 *   - Coach-side writes require role ∈ {coach, owner}. The controller
 *     enforces this with RolesGuard; the service re-checks via
 *     assertCoach() before any coach_id-owned write as a defense-in-depth
 *     server-authoritative gate (R22).
 *   - A coach can only read/mutate their own plans (coach_id = req.user.id).
 *   - Assignment creation checks that the target client belongs to the
 *     coach.
 *   - Archived plans are excluded from default list queries.
 *
 * Idempotency:
 *   - Coach mutations (create plan, update plan, replace exercises,
 *     create assignment) accept an Idempotency-Key UUID. The service
 *     stores the response in WorkoutBuilderIdempotencyKey keyed by
 *     (user_id, route_key, idempotency_key); retries replay the cached
 *     response without re-executing.
 *   - Assignment completion uses a per-assignment idempotency_key stored
 *     on the row itself; replays return the original record.
 *
 * Soft-archive on setExercises:
 *   - The prior exercise rows are soft-archived (archived_at = now) rather
 *     than deleted, so the partial unique index on (workout_plan_id, order)
 *     can re-use order slots cleanly and historical rows remain auditable.
 *
 * MWB-1 (§3.3) snapshots:
 *   - assignPlan writes an immutable ClientWorkoutAssignmentSnapshot inside
 *     the assign transaction. Assigned clients render from that snapshot, so
 *     a coach may freely edit a plan that already has active assignments
 *     (the legacy 409 guard is removed). Pre-MWB-1 assignments have no
 *     snapshot and fall back to the live workout_plan join.
 */

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  forwardRef,
  Inject,
  Injectable,
  Logger,
  NotFoundException,
  Optional,
} from '@nestjs/common';
import { createHash } from 'node:crypto';
import { ClientWorkoutAssignment, Prisma } from '@prisma/client';
import { type GiveResult, giveToSeveral, refused } from '../common/give-to-several';
import { closedPieces, openWorkoutsWhere } from '../checkout/dunning-v2/unpaid-plan-pieces';
import { PrismaService } from '../prisma.service';
import { DripTriggerService } from '../packages/drip-trigger.service';
import { SubCoachScopeService } from '../sub-coach/sub-coach-scope.service';
import { NotificationsService } from '../notifications/notifications.service';
import { NotificationKind } from '../notifications/notification-kind';
import { isMwbTemplatesEnabled } from './mwb-templates.feature';
import {
  assertLastDayMayGo,
  lockProgramMaster,
  programDaysWhere,
  savedWorkoutsWhere,
} from './program-guards';
import { inTenantWhere, planStaysInTenantWhere, programStaysInTenantWhere } from './tenant-clients';
import {
  alternativesOf,
  type AssignmentExerciseRow,
  parseAssignmentRows,
  planMetaJson,
  unitOf,
} from './plan-exercise-fields';
import { nameForClient } from './program-name';
import { visibleAssignmentExercises } from './assignment-exercises';
import { coachChanges, readEdits, type CoachChanges } from './plan-day-edits';
import { findRemovedDays, isStillThePlan, type KeptExercises } from './planned-workout-removal';
import { keepTrainedVersion } from './trained-version';
import { onceMoreAfterConflict } from './write-conflict';
import {
  AssignProgramDto,
  CloneProgramResultDto,
  CompleteAssignmentDto,
  CreateAssignmentDto,
  CreateSeveralAssignmentsDto,
  CreateWorkoutPlanDto,
  UpdateAssignmentDto,
  UpdateWorkoutPlanDto,
  UpsertExerciseRowDto,
} from './workout-builder.dto';

/** Hard cap so paginated list endpoints can't be coerced into unbounded reads. */
export const WORKOUT_BUILDER_PAGE_MAX = 50;

/**
 * WORKOUT-CLAIM: a claim still in progress after this long belongs to a server that stopped in the
 * middle (a transaction lives a few seconds). Under the two minutes after which a paid web checkout
 * without an account is tried again.
 */
const CLAIM_LEFT_AFTER_MS = 90_000;

/** A claim as its one holder knows it: who takes it over moves `updated_at`, and the one before holds nothing. */
type Claim = { id: string; updated_at: Date };
const heldBy = ({ id, updated_at }: Claim) => ({ id, updated_at, status: 'in_progress' });

// MWB-2 — stable namespace id for the clone-to-client advisory lock.
// pg_advisory_xact_lock(int4, int4) is keyed on TWO 32-bit ints; a dedicated
// namespace (the first arg) keeps these locks from colliding with any other
// advisory-lock user in the schema (e.g. the package-contents 'pkgc' lock).
// ASCII 'mwbc' (MWB clone). The only requirement is uniqueness across the
// codebase.
export const ADVISORY_LOCK_NAMESPACE_MWB_CLONE = 0x6d_77_62_63;

export interface PaginatedQuery {
  limit?: number;
  cursor?: string | null;
}

export interface Paginated<T> {
  items: T[];
  nextCursor: string | null;
}

// Must match LOCK_NS_PROGRAM_GRID in program-library.service.ts ('MWBG'): the
// legacy plan archive route and the library grid writes serialise per program.
const LOCK_NS_PROGRAM_GRID = 0x4d574247;

/** What a client's day takes from the workout it is made of: the frozen copy (§3.3) and the coach's note. */
const PLAN_OF_A_DAY = {
  id: true,
  name: true,
  type: true,
  version: true,
  day_note: true,
  archived_at: true,
  exercises: {
    where: { archived_at: null },
    orderBy: { order: 'asc' },
    select: {
      exercise_external_id: true,
      order: true,
      sets: true,
      reps_or_duration_seconds: true,
      weight_lbs: true,
      rest_seconds: true,
      superset_group_id: true,
      notes: true,
      alternative_external_ids: true,
      unit: true,
    },
  },
} satisfies Prisma.WorkoutPlanSelect;
type PlanOfADay = Prisma.WorkoutPlanGetPayload<{ select: typeof PLAN_OF_A_DAY }>;

@Injectable()
export class WorkoutBuilderService {
  private readonly logger = new Logger(WorkoutBuilderService.name);

  constructor(
    private readonly prisma: PrismaService,
    // PR-11 — optional injection for the on_completion drip trigger. Marked
    // @Optional so legacy unit-tests that construct WorkoutBuilderService
    // with a single PrismaService keep working (the dozens of pre-existing
    // tests under test/workout-builder.service.spec.ts and the materialiser
    // suite construct the service directly). forwardRef breaks the
    // module-load cycle PackagesModule <-> WorkoutBuilderModule that would
    // otherwise form via AssignableAssetResolversModule's transitive imports.
    @Optional()
    @Inject(forwardRef(() => DripTriggerService))
    private readonly dripTrigger?: DripTriggerService,
    // MWB-1 — sub-coach scope (§7.2). Injected to widen client-access checks
    // from "head coach owns client" to "head coach OR sub-coach with an open
    // assignment". @Optional so the dozens of pre-existing unit tests that
    // construct WorkoutBuilderService with just a PrismaService keep working;
    // when absent we fall back to the head-coach-only ownership check.
    @Optional()
    private readonly subCoachScope?: SubCoachScopeService,
    // MWB-1 — coach-driven assignment push (§3.3 gap (i)). Mirrors the AI
    // assign-workout materialiser's WORKOUT_ASSIGNED push so a human-assigned
    // workout notifies the client too. @Optional + fire-and-forget: a missing
    // service or a push failure never blocks the authoritative assignment row.
    @Optional()
    private readonly notifications?: NotificationsService,
  ) {}

  // ─── RBAC guard ───────────────────────────────────────────────────────────

  /**
   * Server-authoritative coach gate. The controller's RolesGuard already
   * blocks non-coach roles, but every coach-side write also re-checks
   * here so a misconfigured guard (or a service called from a non-HTTP
   * path) can never create coach_id-owned data on behalf of a student.
   */
  private async assertCoach(userId: string): Promise<void> {
    const user = await this.prisma.user.findUnique({
      where: { id: userId },
      select: { role: true },
    });
    if (!user) throw new ForbiddenException('User not found');
    if (user.role !== 'coach' && user.role !== 'owner') {
      throw new ForbiddenException('Coach role required');
    }
  }

  // ─── Pagination helpers ───────────────────────────────────────────────────

  private resolveLimit(raw?: number): number {
    if (typeof raw !== 'number' || !Number.isFinite(raw) || raw <= 0) {
      return WORKOUT_BUILDER_PAGE_MAX;
    }
    return Math.min(Math.floor(raw), WORKOUT_BUILDER_PAGE_MAX);
  }

  /**
   * Keyset pagination cursor. We encode the sort-leading field plus the
   * row id so two rows sharing the same timestamp can still be ordered
   * deterministically. The encoded payload is base64'd so it stays
   * opaque to clients.
   *
   * Format (after base64 decode): `${isoTimestamp}|${id}`
   */
  private encodeCursor(timestamp: Date | string, id: string): string {
    const iso = typeof timestamp === 'string' ? timestamp : timestamp.toISOString();
    return Buffer.from(`${iso}|${id}`, 'utf8').toString('base64');
  }

  private decodeCursor(cursor: string | null | undefined): { timestamp: Date; id: string } | null {
    if (!cursor) return null;
    try {
      const raw = Buffer.from(cursor, 'base64').toString('utf8');
      const sep = raw.indexOf('|');
      if (sep <= 0) return null;
      const iso = raw.slice(0, sep);
      const id = raw.slice(sep + 1);
      const timestamp = new Date(iso);
      if (Number.isNaN(timestamp.getTime()) || !id) return null;
      return { timestamp, id };
    } catch {
      return null;
    }
  }

  // ─── Idempotency helper ──────────────────────────────────────────────────

  /**
   * Generic per-user idempotency. RACE-SAFE: the key is CLAIMED atomically
   * BEFORE the mutation runs, not after.
   *
   * Flow:
   *   1. Attempt to insert a ledger row with status='in_progress'.
   *      - P2002 (duplicate key) → another request already holds the key.
   *        - If existing.status === 'completed': return cached response.
   *        - If existing.status === 'in_progress': 409 — concurrent retry.
   *   2. If the insert succeeded, run op(). The lock is the in_progress row.
   *   3. Update the same row to status='completed' with the response.
   *   4. If op() throws, delete the in_progress row so the caller can retry.
   *   Steps 3 and 4 are for the one who holds the claim (heldBy): anybody else
   *   gets the 409 of step 1, and the row stays as it is.
   *
   * With `writtenUnder`, op() does step 3 itself, in the transaction of its
   * mutation (saveAnswer). A claim left in progress then wrote nothing, and a
   * retry takes it over once it is old (CLAIM_LEFT_AFTER_MS). Only a server from
   * before this rule may have written under it: `writtenUnder` finds that row,
   * by the time of the claim, and it is the answer.
   *
   * This ensures the protected mutation runs exactly once even under
   * concurrent retries with the same key — not just that the same response
   * is returned after duplicate side effects.
   */
  async withIdempotency<T>(
    userId: string,
    routeKey: string,
    idempotencyKey: string | null | undefined,
    op: (claim: Claim | null) => Promise<T>,
    // Owner 4: the assignment rows a cached body holds. A completed replay
    // returns it only while each row's client is still this user's
    // (assertCanAccessClient), whatever client the retry names; else that
    // guard's error, with no write and no push.
    cachedAssignmentIds?: (cached: T) => string[],
    writtenUnder?: (claimedAt: Date) => Promise<T | null>,
  ): Promise<T> {
    if (!idempotencyKey) return op(null);

    // Step 1: atomically claim the key.
    let claim: Claim;
    try {
      const updated_at = new Date();
      const { id } = await this.prisma.workoutBuilderIdempotencyKey.create({
        data: {
          user_id: userId,
          route_key: routeKey,
          idempotency_key: idempotencyKey,
          status: 'in_progress',
          updated_at,
        },
      });
      claim = { id, updated_at };
    } catch (err) {
      if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === 'P2002') {
        // Another request already holds (or completed with) this key.
        const existing = await this.prisma.workoutBuilderIdempotencyKey.findUnique({
          where: {
            WorkoutBuilderIdempotencyKey_user_route_key_key: {
              user_id: userId,
              route_key: routeKey,
              idempotency_key: idempotencyKey,
            },
          },
        });
        if (!existing) {
          // Race: row was just deleted (op() failed). Try once more.
          throw new ConflictException('Request in progress — retry in a moment');
        }
        if (existing.status === 'completed') {
          const cached = existing.response_json as unknown as T;
          if (cachedAssignmentIds) {
            const rows = await this.prisma.clientWorkoutAssignment.findMany({
              where: { id: { in: cachedAssignmentIds(cached) } },
              select: { client_id: true },
              distinct: ['client_id'],
            });
            for (const row of rows) await this.assertCanAccessClient(userId, row.client_id);
          }
          return cached;
        }
        // status === 'in_progress' → concurrent retry. Surface 409 so
        // the client can back off; we do NOT run the mutation a second time.
        const taken = writtenUnder && (await this.takeLeftClaim(existing.id));
        if (!taken) throw new ConflictException('Request in progress — retry in a moment');
        claim = taken;
        const written = await writtenUnder(existing.created_at);
        if (written) {
          await this.saveAnswer(this.prisma, claim, written);
          return written;
        }
      } else {
        throw err;
      }
    }

    // Step 2: run the protected operation under the claim.
    let result: T;
    try {
      result = await op(claim);
    } catch (err) {
      // Release the claim so the client can retry with the same key.
      // best-effort: ignore delete failures so the original error wins.
      try {
        await this.prisma.workoutBuilderIdempotencyKey.deleteMany({ where: heldBy(claim) });
      } catch {
        /* swallow */
      }
      throw err;
    }

    // Step 3: persist the cached response and flip status to 'completed'.
    if (!writtenUnder) await this.saveAnswer(this.prisma, claim, result);

    return result;
  }

  /** Throws when `claim` is not held any more, so what was written with it in one transaction is not kept. */
  private async saveAnswer(db: Prisma.TransactionClient, claim: Claim, answer: unknown) {
    const { count } = await db.workoutBuilderIdempotencyKey.updateMany({
      where: heldBy(claim),
      data: {
        status: 'completed',
        response_json: answer as Prisma.InputJsonValue,
        status_code: 200,
      },
    });
    if (count !== 1) throw new ConflictException('Request in progress — retry in a moment');
  }

  /** One caller gets it: the write moves updated_at, so the next one finds a claim that is young again. */
  private async takeLeftClaim(id: string): Promise<Claim | null> {
    const updated_at = new Date();
    const left = { lt: new Date(updated_at.getTime() - CLAIM_LEFT_AFTER_MS) };
    const { count } = await this.prisma.workoutBuilderIdempotencyKey.updateMany({
      where: { id, status: 'in_progress', updated_at: left },
      data: { updated_at },
    });
    return count === 1 ? { id, updated_at } : null;
  }

  // ─── WorkoutPlan ──────────────────────────────────────────────────────────

  /**
   * Coach plan list. Keyset paginated by (created_at DESC, id DESC) so
   * newest plans come first and the ordering matches the composite
   * index (coach_id, archived_at, created_at DESC) without a sort step.
   */
  async listPlans(coachId: string, query: PaginatedQuery = {}): Promise<Paginated<unknown>> {
    await this.assertCoach(coachId);
    const limit = this.resolveLimit(query.limit);
    const decoded = this.decodeCursor(query.cursor);
    // (created_at, id) DESC tiebreak: next page starts strictly after
    // the cursor row. Use OR to express the lexicographic "<".
    const cursorWhere: Prisma.WorkoutPlanWhereInput | undefined = decoded
      ? {
          OR: [
            { created_at: { lt: decoded.timestamp } },
            {
              created_at: decoded.timestamp,
              id: { lt: decoded.id },
            },
          ],
        }
      : undefined;
    const items = await this.prisma.workoutPlan.findMany({
      where: {
        coach_id: coachId,
        archived_at: null,
        // Owner 4: a moved client's copy leaves the list before paging.
        AND: [planStaysInTenantWhere(coachId)],
        ...(cursorWhere ?? {}),
      },
      orderBy: [{ created_at: 'desc' }, { id: 'desc' }],
      take: limit + 1,
      include: {
        exercises: {
          where: { archived_at: null },
          orderBy: { order: 'asc' },
        },
      },
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? this.encodeCursor(last.created_at, last.id) : null;
    return { items: page, nextCursor };
  }

  async getPlan(coachId: string, planId: string) {
    await this.assertCoach(coachId);
    const plan = await this.prisma.workoutPlan.findUnique({
      where: { id: planId },
      include: {
        exercises: {
          where: { archived_at: null },
          orderBy: { order: 'asc' },
        },
      },
    });
    if (!plan) throw new NotFoundException('Workout plan not found');
    if (plan.coach_id !== coachId && !(await this.canOpenTeamProgramDay(coachId, plan))) {
      throw new ForbiddenException();
    }
    await this.assertNotMovedClientCopy(plan);
    return plan;
  }

  /**
   * S-MWB-2 — a program day plan carries the TENANT (head coach) id, so a team
   * sub-coach failed the bare ownership check above even for a program they
   * authored. Allow the open when the caller is an in-team sub-coach of the
   * plan's tenant (membership-checked, never a bare coach_id) AND the plan is a
   * day of a library master they own or one shared with the team. Owner-only
   * masters of the head coach stay closed (403, never a 404 leak).
   */
  private async canOpenTeamProgramDay(
    callerId: string,
    plan: { coach_id: string; program_id: string | null },
  ): Promise<boolean> {
    if (!plan.program_id || !this.subCoachScope) return false;
    const headCoachId = await this.subCoachScope.getHeadCoachIdForSubCoach(callerId);
    if (headCoachId === null || headCoachId !== plan.coach_id) return false;
    const program = await this.prisma.workoutProgram.findUnique({
      where: { id: plan.program_id },
      select: { is_template: true, owner_user_id: true, visibility: true },
    });
    if (!program?.is_template) return false;
    return program.owner_user_id === callerId || program.visibility === 'tenant_shared';
  }

  async createPlan(coachId: string, dto: CreateWorkoutPlanDto, idempotencyKey?: string | null) {
    await this.assertCoach(coachId);
    // B-REV0-126: a new workout gets its revision 0 in the same transaction, so autosave, undo and Ask AI have the
    // baseline they need (a null head made every one of them answer 409 "changed on another screen").
    return this.withIdempotency(coachId, 'workout-builder:createPlan', idempotencyKey, () =>
      this.prisma.$transaction(async (tx) => {
        const plan = await tx.workoutPlan.create({
          data: {
            coach_id: coachId,
            name: dto.name,
            type: dto.type,
            duration_estimate_minutes: dto.duration_estimate_minutes ?? null,
          },
        });
        const revision = await tx.workoutPlanRevision.create({
          data: {
            workout_plan_id: plan.id,
            revision_index: 0,
            exercises_json: this.serialiseExerciseRows([]),
            plan_meta_json: planMetaJson(plan),
            author_id: coachId,
            author_kind: 'coach',
            cause: 'initial',
          },
        });
        return tx.workoutPlan.update({
          where: { id: plan.id },
          data: { head_revision_id: revision.id },
          include: { exercises: true },
        });
      }),
    );
  }

  async updatePlan(
    coachId: string,
    planId: string,
    dto: UpdateWorkoutPlanDto,
    idempotencyKey?: string | null,
  ) {
    await this.assertCoach(coachId);
    await this.assertPlanOwnership(coachId, planId);
    return this.withIdempotency(
      coachId,
      `workout-builder:updatePlan:${planId}`,
      idempotencyKey,
      async () => {
        const where = { id: planId, archived_at: null };
        const data = {
          ...(dto.name !== undefined && { name: dto.name }),
          ...(dto.type !== undefined && { type: dto.type }),
          ...(dto.duration_estimate_minutes !== undefined && {
            duration_estimate_minutes: dto.duration_estimate_minutes,
          }),
        };
        // COPY-WEEK-BE: asked in the write itself, so that a workout archived in this very second takes no save.
        // WORKOUT-GONE-BE: a write of no column counts no row, so a change with nothing in it only asks.
        const count =
          Object.keys(data).length > 0
            ? (await this.prisma.workoutPlan.updateMany({ where, data })).count
            : await this.prisma.workoutPlan.count({ where });
        if (count === 0) throw new NotFoundException('Workout plan not found');
        return this.prisma.workoutPlan.findUniqueOrThrow({
          where: { id: planId },
          include: {
            exercises: {
              where: { archived_at: null },
              orderBy: { order: 'asc' },
            },
          },
        });
      },
    );
  }

  /**
   * Soft-archive a plan.
   *
   * P1-4 (audit #5): uses a single conditional `updateMany WHERE
   * archived_at IS NULL` so two concurrent archive requests can't both
   * stamp the timestamp. The first matches and stamps; the second sees
   * count=0 and falls through to re-read the row. Both return the same
   * (archived) record without a transaction.
   *
   * Idempotency ledger is still consulted so concurrent retries collapse
   * to one cached response just like the other coach writes.
   */
  async archivePlan(coachId: string, planId: string, idempotencyKey?: string | null) {
    await this.assertCoach(coachId);
    await this.assertPlanOwnership(coachId, planId);
    return this.withIdempotency(
      coachId,
      `workout-builder:archivePlan:${planId}`,
      idempotencyKey,
      async () => {
        // Atomic conditional update — safe under concurrent DELETEs.
        // Whichever request matches first stamps archived_at; replays
        // (and concurrent losers) match zero rows and no-op.
        const target = await this.prisma.workoutPlan.findUnique({
          where: { id: planId },
          select: { program_id: true },
        });
        const programId = target?.program_id ?? null;
        if (programId) {
          // S-MWB-2 C-640-5: a program day archived through the legacy plan
          // route takes the same grid lock as the library clear-day route and
          // obeys the same rule, so a master a package delivers (or an active
          // consultation set uses, B-640-11) never empties.
          await this.prisma.$transaction(async (tx) => {
            await tx.$executeRaw`SELECT pg_advisory_xact_lock(${LOCK_NS_PROGRAM_GRID}::int4, hashtext(${programId}))`;
            await this.assertPackagedProgramKeepsADay(tx, programId, planId);
            await tx.workoutPlan.updateMany({
              where: { id: planId, coach_id: coachId, archived_at: null },
              data: { archived_at: new Date() },
            });
          });
        } else {
          await this.prisma.workoutPlan.updateMany({
            where: { id: planId, coach_id: coachId, archived_at: null },
            data: { archived_at: new Date() },
          });
        }

        // Re-read the row regardless. Handles both first-archive and
        // replay: in both cases we return the now-archived plan.
        const plan = await this.prisma.workoutPlan.findUnique({
          where: { id: planId },
        });
        if (!plan) throw new NotFoundException('Workout plan not found');
        if (plan.coach_id !== coachId) throw new ForbiddenException();
        return plan;
      },
    );
  }

  /**
   * Refuse to archive the last live day of a program that a live package
   * delivers or an active consultation set uses (typed 409, same codes
   * and copy as the library clear-day route). Takes the master's row lock
   * first (C-640-5), the lock "Add to package" re-counts days under.
   */
  private async assertPackagedProgramKeepsADay(
    tx: Prisma.TransactionClient,
    programId: string,
    planId: string,
  ): Promise<void> {
    const master = await lockProgramMaster(tx, programId);
    if (!master) return;
    const others = await tx.workoutPlan.count({
      where: { ...programDaysWhere(master), id: { not: planId } },
    });
    if (others > 0) return;
    await assertLastDayMayGo(tx, master);
  }

  // ─── WorkoutPlanExercise rows ─────────────────────────────────────────────

  /**
   * Replace the live exercise rows for a plan.
   *
   * If the plan already has any active (non-completed) assignments, the
   * existing live rows are soft-archived (archived_at = now) so the
   * assigned clients keep seeing the snapshot they were assigned. If
   * there are no active assignments, soft-archiving still happens — it
   * is the safe default and keeps history queryable.
   *
   * Read paths filter WHERE archived_at IS NULL, so the new rows become
   * the visible list. The partial unique index on (workout_plan_id,
   * order) WHERE archived_at IS NULL prevents two live rows from
   * colliding on the same order slot.
   */
  async setExercises(
    coachId: string,
    planId: string,
    rows: UpsertExerciseRowDto[],
    idempotencyKey?: string | null,
  ) {
    // Static (non-volatile) request-shape validation runs outside the
    // ledger so a malformed retry never claims an idempotency key.
    const orders = rows.map((r) => r.order);
    if (new Set(orders).size !== orders.length) {
      throw new BadRequestException('Exercise order values must be unique within a plan');
    }

    // Owner 4: auth runs before the ledger, so a saved key replays only while
    // the plan is still this coach's (a moved client's copy is not found).
    await this.assertCoach(coachId);
    await this.assertPlanOwnership(coachId, planId);
    return this.withIdempotency(
      coachId,
      `workout-builder:setExercises:${planId}`,
      idempotencyKey,
      async () => {
        // The exercise mutation is serialised against concurrent
        // setExercises calls on the same plan via a `FOR UPDATE` lock on
        // the WorkoutPlan row inside a serializable transaction, so two
        // concurrent edits cannot interleave their soft-archive + insert.
        //
        // MWB-1 (§3.3): the legacy 409 "plan has active assignments" guard is
        // REMOVED. Editing an assigned plan is now safe because each
        // assignment carries an immutable ClientWorkoutAssignmentSnapshot
        // taken at assign time — assigned clients keep seeing exactly the
        // workout they were given regardless of later edits to the source
        // plan. Coaches can therefore freely iterate on a plan that already
        // has active assignments.
        const save = () =>
          this.prisma.$transaction(
            async (tx) => {
              // Lock the plan row to serialise against concurrent
              // setExercises() writers. The ownership check above already
              // confirmed the plan exists, but we still re-check inside
              // the lock because a concurrent archive could have run.
              const planRows = await tx.$queryRaw<{ id: string; archived_at: Date | null }[]>`
              SELECT "id", "archived_at" FROM "WorkoutPlan"
              WHERE "id" = ${planId}
              FOR UPDATE
            `;
              if (planRows.length === 0 || planRows[0].archived_at) {
                throw new NotFoundException('Workout plan not found');
              }

              // Soft-archive all live rows. The partial unique index only
              // applies WHERE archived_at IS NULL, so once we stamp these
              // rows the new ones can re-use their order slots cleanly.
              await tx.workoutPlanExercise.updateMany({
                where: { workout_plan_id: planId, archived_at: null },
                data: { archived_at: new Date() },
              });

              if (rows.length > 0) {
                await tx.workoutPlanExercise.createMany({
                  data: rows.map((r) => ({
                    workout_plan_id: planId,
                    exercise_external_id: r.exercise_external_id,
                    order: r.order,
                    sets: r.sets,
                    reps_or_duration_seconds: r.reps_or_duration_seconds,
                    weight_lbs: r.weight_lbs ?? null,
                    rest_seconds: r.rest_seconds ?? null,
                    superset_group_id: r.superset_group_id ?? null,
                    notes: r.notes ?? null,
                    alternative_external_ids: alternativesOf(r),
                    unit: unitOf(r),
                  })),
                });
              }

              // B-REV0-126: the explicit Save also moves the plan's head revision, so the head always matches the rows the
              // coach saved. Otherwise the next Ask AI apply or autosave rebuilt the workout from an older (or empty) head.
              await this.recordSavedRevision(tx, planId, coachId, rows);

              return tx.workoutPlanExercise.findMany({
                where: { workout_plan_id: planId, archived_at: null },
                orderBy: { order: 'asc' },
              });
            },
            { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
          );
        // WORKOUT-GONE-BE: an undo, a copy or a rename in the same second ends the first try. The second one sees what
        // that left: a workout to save, or one that is gone.
        return onceMoreAfterConflict(save);
      },
    );
  }

  // ─── ClientWorkoutAssignment ──────────────────────────────────────────────

  async assignPlan(
    coachId: string,
    planId: string,
    dto: CreateAssignmentDto,
    idempotencyKey?: string | null,
    bought = false,
  ) {
    // Owner 4: the plan and client checks run before the ledger, so a saved
    // key replays only while both are still this coach's.
    await this.assertCoach(coachId);
    await this.assertPlanOwnership(coachId, planId);
    // MWB-1 (§7.2): widen from head-coach-only to head-coach OR open
    // sub-coach. Legacy head-coach behaviour is preserved exactly when
    // SubCoachScopeService is not wired (unit-test construction).
    if (bought) await this.assertCanAccessClient(coachId, dto.client_id);
    else await this.assertMayGiveTo(coachId, dto.client_id);
    return this.withIdempotency(
      coachId,
      `workout-builder:assignPlan:${planId}`,
      idempotencyKey,
      async (claim) => {
        // MWB-1 (§3.3): the assignment row AND its immutable plan snapshot are
        // written in one transaction so a client can never observe an
        // assignment without its frozen exercise list. Later coach edits to
        // the source plan never mutate the snapshot (read path renders it).
        // WORKOUT-CLAIM: and the claim's answer with them.
        const created = await this.prisma.$transaction(async (tx) => {
          const given = await this.giveWorkout(tx, coachId, planId, dto, bought);
          if (claim) await this.saveAnswer(tx, claim, given);
          return given;
        });

        // Fire-and-forget WORKOUT_ASSIGNED push (mirrors the AI assign path).
        this.emitAssignmentPush(dto.client_id, created.id, planId);
        return created;
      },
      (cached) => [cached.id],
      // The frozen copy has the time it was written; the day itself may have been moved since.
      (claimedAt) => {
        const gte = claimedAt;
        const lt = new Date(claimedAt.getTime() + CLAIM_LEFT_AFTER_MS);
        return this.prisma.clientWorkoutAssignment.findFirst({
          where: {
            workout_plan_id: planId,
            client_id: dto.client_id,
            assigned_by_coach_id: coachId,
            snapshot: { created_at: { gte, lt } },
          },
        });
      },
    );
  }

  /**
   * The assignment and its frozen copy: for one client, and for each of several. A workout that was taken out goes to
   * nobody new; only a client who `bought` it gets it all the same.
   */
  private async giveWorkout(
    tx: Prisma.TransactionClient,
    coachId: string,
    planId: string,
    dto: CreateAssignmentDto,
    bought = false,
  ) {
    const plan = await this.readPlanToGive(tx, planId);
    if (plan.archived_at && !bought) throw new NotFoundException('Workout plan not found');
    const assignment = await tx.clientWorkoutAssignment.create({
      data: {
        workout_plan_id: planId,
        client_id: dto.client_id,
        assigned_by_coach_id: coachId,
        scheduled_for: new Date(dto.scheduled_for),
        scheduled_time: dto.scheduled_time ?? null,
        ...(plan.day_note ? { client_note: plan.day_note } : {}),
      },
    });
    await this.writeAssignmentSnapshot(tx, assignment.id, plan);
    return assignment;
  }

  /** ALREADY-UNTIL-BE: archived in the middle of a press for several, it goes to nobody still to come. */
  private async assertNotArchived(tx: Prisma.TransactionClient, planId: string) {
    const where = { id: planId, archived_at: null };
    const live = await tx.workoutPlan.findFirst({ where, select: { id: true } });
    if (!live) throw new NotFoundException('Workout plan not found');
  }

  /** SEVERAL-CLIENTS-BE: the workout is checked, then each client on its own (giveToSeveral). */
  async assignPlanToSeveral(coachId: string, planId: string, dto: CreateSeveralAssignmentsDto) {
    await this.assertCoach(coachId);
    const plan = await this.assertPlanOwnership(coachId, planId);
    if (plan.archived_at) throw new NotFoundException('Workout plan not found');
    const { client_ids, ...when } = dto;
    // "That day" is the UTC day of scheduled_for: a day sent as a date or as its noon is the same one.
    const day = new Date(when.scheduled_for).setUTCHours(0, 0, 0, 0);
    if (Number.isNaN(day)) throw new BadRequestException('scheduled_for must be a day');
    const that_day = { gte: new Date(day), lt: new Date(day + 24 * 60 * 60 * 1000) };
    const give = async (tx: Prisma.TransactionClient, client_id: string): Promise<GiveResult> => {
      await this.assertNotArchived(tx, planId);
      try {
        await this.assertMayGiveTo(coachId, client_id, tx);
      } catch (err) {
        if (err instanceof NotFoundException) return refused('client_not_found');
        if (err instanceof ForbiddenException) return refused('not_your_client');
        throw err;
      }
      // UNPAID-PLAN-CLOSES-BE: a day of a closed plan is not one the client has.
      const notClosed = openWorkoutsWhere(await closedPieces(tx, client_id));
      const own = { workout_plan_id: planId, client_id, completed_at: null };
      const open = await tx.clientWorkoutAssignment.findFirst({
        where: { ...own, scheduled_for: that_day, ...notClosed },
        select: { id: true },
      });
      if (open) return { status: 'already_assigned', assignment_id: open.id };
      const { id } = await this.giveWorkout(tx, coachId, planId, { client_id, ...when });
      return { status: 'assigned', assignment_id: id };
    };
    const { prisma, logger } = this;
    return giveToSeveral({ prisma, logger }, planId, client_ids, give, (client_id, id) =>
      this.emitAssignmentPush(client_id, id, planId),
    );
  }

  /**
   * Per-plan assignment list. Keyset paginated by (scheduled_for ASC,
   * id ASC) so upcoming sessions come first and ordering matches the
   * (workout_plan_id, scheduled_for) composite index.
   */
  async listAssignments(
    coachId: string,
    planId: string,
    query: PaginatedQuery = {},
  ): Promise<Paginated<unknown>> {
    await this.assertCoach(coachId);
    await this.assertPlanOwnership(coachId, planId);
    const limit = this.resolveLimit(query.limit);
    const decoded = this.decodeCursor(query.cursor);
    const cursorWhere: Prisma.ClientWorkoutAssignmentWhereInput | undefined = decoded
      ? {
          OR: [
            { scheduled_for: { gt: decoded.timestamp } },
            {
              scheduled_for: decoded.timestamp,
              id: { gt: decoded.id },
            },
          ],
        }
      : undefined;
    const items = await this.prisma.clientWorkoutAssignment.findMany({
      where: {
        workout_plan_id: planId,
        client: await this.stillTheirClientsWhere(coachId),
        ...(cursorWhere ?? {}),
      },
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
      take: limit + 1,
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? this.encodeCursor(last.scheduled_for, last.id) : null;
    return { items: page, nextCursor };
  }

  /**
   * Owner 4: a client who moved to another coach leaves this coach's lists at
   * once; their rows are kept, so history follows the client. A sub-coach
   * keeps the clients they may open now. A head coach keeps clients whose
   * coach is them or an active sub-coach on their team (the team chain).
   */
  private async stillTheirClientsWhere(coachId: string): Promise<Prisma.UserWhereInput> {
    if (this.subCoachScope && (await this.subCoachScope.isSubCoach(coachId))) {
      return { id: { in: await this.subCoachScope.getAuthorizedClientIds(coachId) } };
    }
    return inTenantWhere(coachId);
  }

  /**
   * Client-facing: list the calling user's assignments, including the
   * owning plan and its live (non-archived) exercises in order.
   * Restricted to client_id = userId so a leaked URL cannot expose
   * another user's training history (defense-in-depth atop RLS).
   */
  async listMyAssignments(userId: string, query: PaginatedQuery = {}): Promise<Paginated<unknown>> {
    const limit = this.resolveLimit(query.limit);
    const decoded = this.decodeCursor(query.cursor);
    const cursorWhere: Prisma.ClientWorkoutAssignmentWhereInput | undefined = decoded
      ? {
          OR: [
            { scheduled_for: { gt: decoded.timestamp } },
            {
              scheduled_for: decoded.timestamp,
              id: { gt: decoded.id },
            },
          ],
        }
      : undefined;
    const items = await this.prisma.clientWorkoutAssignment.findMany({
      where: {
        client_id: userId,
        ...(cursorWhere ?? {}),
        // UNPAID-PLAN-CLOSES-BE: not an unfinished day of a plan nobody paid for.
        ...openWorkoutsWhere(await closedPieces(this.prisma, userId)),
      },
      orderBy: [{ scheduled_for: 'asc' }, { id: 'asc' }],
      take: limit + 1,
      include: {
        // MWB-1 (§3.3): include the immutable snapshot. When present, the
        // client reads the frozen exercise list (presentAssignment below);
        // the live join is the backward-compat fallback for pre-MWB-1 rows.
        snapshot: CLIENT_SNAPSHOT,
        adjustment_proposals: ROMAN_APPLIED_PROPOSALS,
        workout_plan: {
          omit: { day_note: true },
          include: {
            exercises: {
              where: { archived_at: null },
              orderBy: { order: 'asc' },
            },
          },
        },
      },
    });
    const hasMore = items.length > limit;
    const page = hasMore ? items.slice(0, limit) : items;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? this.encodeCursor(last.scheduled_for, last.id) : null;
    return { items: page.map((a) => this.presentAssignment(a)), nextCursor };
  }

  /**
   * Client-facing single-assignment read.
   *
   * - 404 when the row does not exist, or is an unfinished day of a plan
   *   closed for want of payment (UNPAID-PLAN-CLOSES-BE), as if taken off.
   * - 403 when the row exists but belongs to a different user.
   * - returns the row when it exists and the caller is the owner.
   *
   * The 403 / 404 split is intentional: it surfaces the right semantic
   * to the mobile app (an unknown id vs. a permission problem) without
   * leaking sensitive cross-tenant detail beyond "this id is taken".
   * The audit explicitly flagged collapsing both into 404 as a P1.
   */
  async getMyAssignment(userId: string, assignmentId: string) {
    const assignment = await this.prisma.clientWorkoutAssignment.findUnique({
      where: { id: assignmentId, ...openWorkoutsWhere(await closedPieces(this.prisma, userId)) },
      include: {
        snapshot: CLIENT_SNAPSHOT,
        adjustment_proposals: ROMAN_APPLIED_PROPOSALS,
        workout_plan: {
          omit: { day_note: true },
          include: {
            exercises: {
              where: { archived_at: null },
              orderBy: { order: 'asc' },
            },
          },
        },
      },
    });
    if (!assignment) {
      throw new NotFoundException('Assignment not found');
    }
    if (assignment.client_id !== userId) {
      throw new ForbiddenException('Access denied');
    }
    return this.presentAssignment(assignment);
  }

  /**
   * Atomically mark an assignment complete.
   *
   * Race-safety: uses a single conditional updateMany() (WHERE
   * completed_at IS NULL) so two concurrent completion requests can't
   * both succeed. Whichever one matches first stamps completed_at; the
   * other sees count=0 and falls through to the "already completed"
   * branch — idempotent if the keys match, conflict if they differ.
   *
   * Authorisation: existence check is separate from ownership check so
   * a foreign assignment gets a 403 (not a 404 that leaks existence).
   *
   * A day a coach took off the plan meanwhile still counts (finishRemovedDay).
   * PLAN-DAYS: then, in a step of its own, the day shows what was trained; the
   * answer waits for it, because the phone reads its days again right after.
   */
  async completeAssignment(clientId: string, assignmentId: string, dto: CompleteAssignmentDto) {
    const finished = await this.recordFinish(clientId, assignmentId, dto);
    await keepTrainedVersion(this.prisma, clientId, assignmentId);
    return finished;
  }

  private async recordFinish(clientId: string, assignmentId: string, dto: CompleteAssignmentDto) {
    // Existence + ownership disambiguation (R22 server-authoritative gate).
    const existing = await this.prisma.clientWorkoutAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        client_id: true,
        completed_at: true,
        completion_idempotency_key: true,
      },
    });
    if (!existing) return this.finishRemovedDay(clientId, assignmentId, dto);
    if (existing.client_id !== clientId) {
      throw new ForbiddenException('Access denied');
    }

    // Fast-path replay: same idempotency key on an already-completed row
    // returns the full record without a write.
    if (existing.completed_at && existing.completion_idempotency_key === dto.idempotency_key) {
      return this.prisma.clientWorkoutAssignment.findUnique({
        where: { id: assignmentId },
      });
    }

    // UNPAID-PLAN-CLOSES: a day whose plan was already closed when the workout
    // began is not found, as when it is read; one begun before is finished.
    const began = dto.started_at ? new Date(dto.started_at) : new Date();
    const closed = await closedPieces(this.prisma, clientId, began);

    // Conditional atomic update: only succeeds if the row is still not
    // completed. Two concurrent requests can't both match.
    const updated = await this.prisma.clientWorkoutAssignment.updateMany({
      where: {
        id: assignmentId,
        client_id: clientId,
        completed_at: null,
        ...openWorkoutsWhere(closed),
      },
      data: { ...this.finishOf(dto), skipped_at: null },
    });

    if (updated.count === 1) {
      const completed = await this.prisma.clientWorkoutAssignment.findUnique({
        where: { id: assignmentId },
      });
      if (completed) await this.onFinished(completed);
      return completed;
    }

    // Update didn't take effect: the row is already completed (by us
    // or by a concurrent request). Re-read and decide.
    const after = await this.prisma.clientWorkoutAssignment.findUnique({
      where: { id: assignmentId },
    });
    if (!after) return this.finishRemovedDay(clientId, assignmentId, dto);
    if (after.client_id !== clientId) {
      throw new ForbiddenException('Access denied');
    }
    if (!after.completed_at) throw new NotFoundException('Assignment not found');
    return this.sameFinish(after, dto);
  }

  /** An already finished row: the same finish again gets it, another one a conflict. */
  private sameFinish(after: ClientWorkoutAssignment, dto: CompleteAssignmentDto) {
    if (after.completion_idempotency_key === dto.idempotency_key) {
      // Idempotent replay — same key, already completed.
      return after;
    }
    // Different key against an already-completed row. Surface as
    // conflict so the mobile client can prompt the user rather than
    // silently overwrite earlier session data.
    throw new ConflictException('Assignment already completed');
  }

  /** What a finish writes on the day. */
  private finishOf(dto: CompleteAssignmentDto) {
    return {
      completed_at: new Date(),
      post_rpe: dto.post_rpe ?? null,
      post_notes: dto.post_notes ?? null,
      completion_idempotency_key: dto.idempotency_key,
      started_at: dto.started_at ? new Date(dto.started_at) : null,
      completion_payload: (dto.completion_payload as Prisma.InputJsonValue) ?? Prisma.JsonNull,
    };
  }

  /**
   * COACH-REMOVES-ANY: the client finished a day that a coach took off the plan
   * while it was open on the phone, or finished without signal. The training
   * happened, so the day is written back under its old id, finished, with its
   * exercises (as the client had them, also when the plan was edited since),
   * and everything goes on as after any finish. Only a day of a removal of
   * THIS client whose plan still exists; anything else is not found.
   */
  private async finishRemovedDay(
    clientId: string,
    assignmentId: string,
    dto: CompleteAssignmentDto,
  ) {
    const [day] = await findRemovedDays(this.prisma, clientId, [assignmentId]);
    if (!day) throw new NotFoundException('Assignment not found');
    let finished: ClientWorkoutAssignment;
    try {
      finished = await this.prisma.$transaction(async (tx) => {
        const row = await tx.clientWorkoutAssignment.create({
          data: {
            id: day.id,
            client_id: clientId,
            workout_plan_id: day.workout_plan_id,
            assigned_by_coach_id: day.assigned_by_coach_id,
            ai_draft_id: day.ai_draft_id,
            scheduled_for: day.scheduled_for,
            scheduled_time: day.scheduled_time,
            ...this.finishOf(dto),
          },
        });
        await this.writeAssignmentSnapshot(tx, row.id, row.workout_plan_id, day);
        return row;
      });
    } catch (e) {
      // Sent twice at the same moment: the other request wrote the day first.
      const first = await this.prisma.clientWorkoutAssignment.findUnique({
        where: { id: assignmentId },
      });
      if (first) return this.sameFinish(first, dto);
      // The plan went with its coach's account: no retry can write the day, and the phone sends a 500 again for good.
      if (e instanceof Prisma.PrismaClientKnownRequestError && e.code === 'P2003') {
        throw new NotFoundException('Assignment not found');
      }
      throw e;
    }
    await this.onFinished(finished);
    return finished;
  }

  private async onFinished(completed: ClientWorkoutAssignment): Promise<void> {
    // PR-11 — fire on_completion drip trigger. Only on the real
    // completion path (updated.count===1), NEVER on the idempotent
    // replay branch above (which short-circuits before this update).
    // Best-effort: DripTriggerService.onContentCompleted never throws,
    // but we wrap defensively so even a future regression in the
    // trigger pipeline cannot break a legitimate workout completion.
    // The asset_type passed matches the snapshot side
    // (workout.resolver.ts handles both 'workout_plan' and
    // 'workout_program' and they reference the same WorkoutPlan id);
    // we pass 'workout_plan' since the DripTriggerService matches
    // ScheduledDrop.asset_type+asset_id verbatim against the snapshot
    // — see drip-trigger.service.ts for why both kinds resolve here.
    if (this.dripTrigger) {
      try {
        await this.dripTrigger.onContentCompleted({
          buyerUserId: completed.client_id,
          assetType: 'workout_plan',
          assetId: completed.workout_plan_id,
        });
        // Also fire for the workout_program alias: a coach may have
        // attached the same plan as cadence_kind=workout_program
        // (the snapshot's asset_type would then be 'workout_program').
        // Both forms resolve to the same underlying WorkoutPlan id —
        // the trigger query filters by asset_type+asset_id so the
        // two emits each scope to their own snapshot type and do not
        // double-fire.
        await this.dripTrigger.onContentCompleted({
          buyerUserId: completed.client_id,
          assetType: 'workout_program',
          assetId: completed.workout_plan_id,
        });
      } catch (err) {
        this.logger.warn(
          `WorkoutBuilderService: DripTrigger emit failed (completion still recorded) assignment=${completed.id}: ${(err as Error).message}`,
        );
      }
    }
  }

  /**
   * C1V2-C1: PATCH /assignments/:id, one field per call. The client moves
   * (scheduled_for) or skips (skip) their own day while it is neither completed
   * nor skipped; a new date runs from two days back (today in every time zone)
   * to seven days ahead; a day closed with an unpaid plan is not found.
   * The client's current coach, or a delegated sub-coach,
   * writes the day's note to the client (client_note) or, C2-C0, its planned
   * time (scheduled_time), and reads back only { id, <that field> }: a coach
   * write never returns the day's logged results, which follow the client's
   * Workouts sharing switch. Anyone else: 403.
   */
  async updateAssignment(
    userId: string,
    assignmentId: string,
    dto: UpdateAssignmentDto,
    now = new Date(),
  ) {
    const sent = [
      dto.scheduled_for != null,
      dto.skip != null,
      dto.client_note !== undefined,
      dto.scheduled_time !== undefined,
    ].filter(Boolean).length;
    if (sent !== 1)
      throw new BadRequestException(
        'Send exactly one of scheduled_for, skip, client_note, scheduled_time',
      );
    const a = await this.prisma.clientWorkoutAssignment.findUnique({
      where: { id: assignmentId },
      select: { client_id: true },
    });
    if (!a) throw new NotFoundException('Assignment not found');
    if (dto.client_note !== undefined || dto.scheduled_time !== undefined) {
      await this.assertCanAccessClient(userId, a.client_id);
      const where = { id: assignmentId };
      if (dto.scheduled_time !== undefined) {
        return this.prisma.clientWorkoutAssignment.update({
          where,
          data: { scheduled_time: dto.scheduled_time },
          select: { id: true, scheduled_time: true },
        });
      }
      return this.prisma.clientWorkoutAssignment.update({
        where,
        data: { client_note: dto.client_note?.trim() || null },
        select: { id: true, client_note: true },
      });
    }
    if (a.client_id !== userId) throw new ForbiddenException('Access denied');
    const at = dto.scheduled_for ? new Date(dto.scheduled_for) : null;
    const day = 24 * 60 * 60 * 1000;
    if (at && (at.getTime() < now.getTime() - 2 * day || at.getTime() > now.getTime() + 7 * day)) {
      throw new BadRequestException('scheduled_for must fall between 2 days ago and 7 days ahead');
    }
    const open = openWorkoutsWhere(await closedPieces(this.prisma, userId, now));
    const mine = { id: assignmentId, client_id: userId, ...open };
    const moved = await this.prisma.clientWorkoutAssignment.updateMany({
      where: { ...mine, completed_at: null, skipped_at: null },
      data: at ? { scheduled_for: at } : { skipped_at: now },
    });
    if (moved.count !== 1) {
      if (open.AND && !(await this.prisma.clientWorkoutAssignment.count({ where: mine })))
        throw new NotFoundException('Assignment not found');
      throw new ConflictException('Assignment already completed or skipped');
    }
    return this.prisma.clientWorkoutAssignment.findUnique({ where: { id: assignmentId } });
  }

  // ─── Guards ───────────────────────────────────────────────────────────────

  private async assertPlanOwnership(coachId: string, planId: string) {
    const plan = await this.prisma.workoutPlan.findUnique({ where: { id: planId } });
    if (!plan) throw new NotFoundException('Workout plan not found');
    if (plan.coach_id !== coachId) throw new ForbiddenException();
    await this.assertNotMovedClientCopy(plan);
    return plan;
  }

  /**
   * Owner 4: a day of a client's program copy is not found for the tenant
   * once that client has moved to another coach (tenant-clients.ts).
   */
  private async assertNotMovedClientCopy(plan: {
    id: string;
    coach_id: string;
    program_id: string | null;
  }) {
    if (!plan.program_id) return;
    const where = { id: plan.id, ...planStaysInTenantWhere(plan.coach_id) };
    if ((await this.prisma.workoutPlan.count({ where })) === 0) {
      throw new NotFoundException('Workout plan not found');
    }
  }

  /**
   * Owner 4: a moved client's program copy is not found as the source of a
   * fork, clone or assignment either (the same rule, tenant-clients.ts).
   */
  private async assertSourceStaysInTenant(
    program: { id: string; coach_id: string },
    notFound: string,
  ) {
    const where = { id: program.id, ...programStaysInTenantWhere(program.coach_id) };
    if ((await this.prisma.workoutProgram.count({ where })) === 0) {
      throw new NotFoundException(notFound);
    }
  }

  private async assertClientBelongsToCoach(coachId: string, clientId: string) {
    const client = await this.prisma.user.findUnique({ where: { id: clientId } });
    if (!client) throw new NotFoundException('Client not found');
    if (client.coach_id !== coachId)
      throw new ForbiddenException('Client does not belong to this coach');
  }

  /**
   * MWB-1 (§7.2) — widened client-access gate. Returns normally when the
   * acting user may act on `clientId`, i.e. EITHER:
   *   - they are the client's head coach/owner (client.coach_id === actingUserId), OR
   *   - they are a sub-coach with an OPEN SubCoachAssignment to that client
   *     (delegated to SubCoachScopeService — the single source of truth).
   *
   * Throws NotFoundException if the client does not exist, ForbiddenException
   * if the acting user has no access. When SubCoachScopeService is not
   * injected (legacy unit-test construction) we degrade to the original
   * head-coach-only check so existing behaviour is preserved exactly.
   * `tx`: a caller's transaction (a draft write's re-check, owner decision
   * 17); every read then runs on its connection.
   */
  async assertCanAccessClient(
    actingUserId: string,
    clientId: string,
    tx?: Prisma.TransactionClient,
  ): Promise<void> {
    await this.clientInReach(actingUserId, clientId, tx);
  }

  /**
   * ARCHIVED-NO-GIVE-BE: may the coach give this client something new? The gate above, and the client stands on the
   * coach's client list (CoachService.getClients, 'active'): an archived one is refused like another coach's client.
   * Reading, changing or taking away what a client has asks the gate alone, and so does what a client has bought.
   */
  async assertMayGiveTo(actingUserId: string, clientId: string, tx?: Prisma.TransactionClient) {
    const client = await this.clientInReach(actingUserId, clientId, tx);
    if (client.archived_at || client.role !== 'student')
      throw new ForbiddenException('Client does not belong to this coach');
  }

  private async clientInReach(
    actingUserId: string,
    clientId: string,
    tx?: Prisma.TransactionClient,
  ) {
    const db: Prisma.TransactionClient = tx ?? this.prisma;
    const client = await db.user.findUnique({
      where: { id: clientId },
      select: { id: true, coach_id: true, deleted_at: true, role: true, archived_at: true },
    });
    // S-MWB-2 B-640-3: account deletion tombstones the User row (deleted_at)
    // rather than deleting it, so a tombstoned client is "not found" here and
    // can never be handed new workouts or program copies.
    if (!client || client.deleted_at) throw new NotFoundException('Client not found');
    // Head coach / owner direct ownership.
    if (client.coach_id === actingUserId) return client;
    // Sub-coach overlay (open SubCoachAssignment). Only consulted when the
    // service is wired with the scope helper.
    if (this.subCoachScope) {
      const ok = tx
        ? await this.subCoachScope.canAccessClient(actingUserId, clientId, tx)
        : await this.subCoachScope.canAccessClient(actingUserId, clientId);
      if (ok) return client;
      // COACH-GONE-DELIVERY: a deleted coach's paid workout drop still reaches its buyer.
      if ((await this.subCoachScope.deliversForGoneCoach?.(actingUserId, clientId, db)) === true)
        return client;
    }
    throw new ForbiddenException('Client does not belong to this coach');
  }

  // ─── MWB-1: programs — fork / clone / fan-out (§3.2, §3.4, §7.3) ──────────

  /**
   * Deep-copy (by value) every day of `source` (programDaysWhere: only rows in
   * its tenant) into `newProgramId`, inside the caller's transaction. Returns
   * the created plans. Each plan gets a fresh id and an `initial`/`clone` revision
   * baseline so undo (later phase) has an anchor. `superset_group_id`s are
   * re-mapped into the NEW plan's namespace so two cloned plans can never
   * collide on a shared group id. Shared by forkTemplate + cloneProgramToClient.
   */
  private async copyProgramPlans(
    tx: Prisma.TransactionClient,
    source: { id: string; coach_id: string },
    newProgramId: string,
    opts: {
      isTemplate: boolean;
      actingUserId: string;
      authorKind: 'coach' | 'sub_coach' | 'ai';
      // 'clone' for clone-to-client, 'initial' for a fork baseline.
      cause: 'clone' | 'initial';
      coachId: string;
    },
  ) {
    const sourcePlans = await tx.workoutPlan.findMany({
      where: programDaysWhere(source),
      orderBy: [{ week_index: 'asc' }, { day_index: 'asc' }],
      include: {
        exercises: {
          where: { archived_at: null },
          orderBy: { order: 'asc' },
        },
      },
    });

    const created: Array<{ id: string }> = [];
    for (const src of sourcePlans) {
      // Per-plan superset namespace remap: deterministic within this plan so
      // grouped exercises stay grouped, but never shared across plans.
      const groupRemap = new Map<string, string>();
      const remapGroup = (g: string | null): string | null => {
        if (g == null) return null;
        const existing = groupRemap.get(g);
        if (existing) return existing;
        const fresh = `${newProgramId}:${created.length}:${groupRemap.size}`;
        groupRemap.set(g, fresh);
        return fresh;
      };

      const newPlan = await tx.workoutPlan.create({
        data: {
          coach_id: opts.coachId,
          name: src.name,
          type: src.type,
          duration_estimate_minutes: src.duration_estimate_minutes,
          day_note: src.day_note,
          program_id: newProgramId,
          week_index: src.week_index,
          day_index: src.day_index,
          is_template: opts.isTemplate,
          version: 1,
          cloned_from_plan_id: src.id,
        },
      });

      const rows = src.exercises.map((e) => ({
        exercise_external_id: e.exercise_external_id,
        order: e.order,
        sets: e.sets,
        reps_or_duration_seconds: e.reps_or_duration_seconds,
        weight_lbs: e.weight_lbs ?? null,
        rest_seconds: e.rest_seconds ?? null,
        superset_group_id: remapGroup(e.superset_group_id ?? null),
        notes: e.notes ?? null,
        alternative_external_ids: alternativesOf(e),
        unit: unitOf(e),
      }));
      if (rows.length > 0) {
        await tx.workoutPlanExercise.createMany({
          data: rows.map((r) => ({ ...r, workout_plan_id: newPlan.id })),
        });
      }

      // Initial revision baseline (§5): full ordered snapshot so undo has
      // an anchor and provenance is preserved (never pruned).
      const revision = await tx.workoutPlanRevision.create({
        data: {
          workout_plan_id: newPlan.id,
          revision_index: 0,
          exercises_json: this.serialiseExerciseRows(rows),
          plan_meta_json: planMetaJson(newPlan),
          author_id: opts.actingUserId,
          author_kind: opts.authorKind,
          cause: opts.cause,
        },
      });
      await tx.workoutPlan.update({
        where: { id: newPlan.id },
        data: { head_revision_id: revision.id },
      });

      created.push({ id: newPlan.id });
    }
    return created;
  }

  /**
   * PROGINSERT: the tenant a fork, clone or program assignment acts in. The
   * same rule as ProgramLibraryService.resolveActor (C13): a coach is a team
   * sub-coach, acting in the head coach's tenant, only with an explicit
   * membership (SubCoachScopeService.getHeadCoachIdForSubCoach). A bare
   * coach_id on a coach row (an old guest checkout) never moves the copy into
   * someone else's tenant. Without the scope helper the actor stays in their
   * own tenant.
   */
  private async actorTenant(
    actingUserId: string,
  ): Promise<{ tenantId: string; authorKind: 'coach' | 'sub_coach' }> {
    const actor = await this.prisma.user.findUnique({
      where: { id: actingUserId },
      select: { id: true },
    });
    if (!actor) throw new ForbiddenException('Acting user not found');
    const headCoachId = this.subCoachScope
      ? await this.subCoachScope.getHeadCoachIdForSubCoach(actingUserId)
      : null;
    return headCoachId
      ? { tenantId: headCoachId, authorKind: 'sub_coach' }
      : { tenantId: actingUserId, authorKind: 'coach' };
  }

  /**
   * MWB-1 (§7.3) — fork a template program into a NEW program owned by the
   * acting user. "Grab a building block, make it your own." The source must
   * be either `visibility='tenant_shared'` within the actor's tenant OR owned
   * by the actor. The fork is a deep copy by value and fully independent of
   * the source thereafter (the sub-coach's editing affordance — no
   * canEditTemplates flag needed; a sub-coach never mutates a shared master).
   */
  async forkTemplate(sourceTemplateId: string, actingUserId: string) {
    const source = await this.prisma.workoutProgram.findUnique({
      where: { id: sourceTemplateId },
    });
    if (!source) throw new NotFoundException('Source template not found');

    // Authorisation: owner, OR a tenant_shared building block within the
    // actor's tenant (head coaches: their own id; seated sub-coaches: their
    // head coach's id, see actorTenant).
    const { tenantId: actorTenantId, authorKind } = await this.actorTenant(actingUserId);
    const isOwner = source.owner_user_id === actingUserId;
    const isSharedInTenant =
      source.visibility === 'tenant_shared' && source.coach_id === actorTenantId;
    if (!isOwner && !isSharedInTenant) {
      throw new ForbiddenException(
        'You may only fork a program you own or a tenant-shared building block in your business',
      );
    }
    await this.assertSourceStaysInTenant(source, 'Source template not found');

    return this.prisma.$transaction(
      async (tx) => {
        const program = await tx.workoutProgram.create({
          data: {
            coach_id: actorTenantId,
            owner_user_id: actingUserId,
            visibility: 'owner_only',
            forked_from_id: sourceTemplateId,
            name: source.name,
            description: source.description,
            weeks: source.weeks,
            days_per_week: source.days_per_week,
            is_template: true,
            goal_tag: source.goal_tag,
            version: 1,
          },
        });
        const plans = await this.copyProgramPlans(tx, source, program.id, {
          isTemplate: true,
          actingUserId,
          authorKind,
          cause: 'initial',
          coachId: actorTenantId,
        });
        return { program, plans };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /**
   * MWB-2 (§3.3, Decision A LOCKED) — clone a master template program onto a
   * specific client. Deep-copy BY VALUE into a NEW non-template program
   * (`cloned_from_id` set) so the coach keeps refining the master without ever
   * disturbing the client mid-program ("grab-a-copy, never mutate source").
   *
   * Order of operations (hard gates, BUILDER_BRIEF + audit P1):
   *   1. FEATURE_MWB_TEMPLATES flag check BEFORE any DB read — fast-fail so the
   *      feature is genuinely unreachable when OFF (R0: never a silent bypass).
   *      Surfaces as 404 to match the route guard, never leaking that the
   *      feature exists.
   *   2. Sub-coach scope check is consulted via assertCanAccessClient (head
   *      coach OR open sub-coach), AFTER cheap role + reachability gates that
   *      decide 403/404 without leaking cross-tenant existence.
   *   3. The whole clone runs in a SERIALIZABLE transaction. INSIDE the
   *      transaction, in order:
   *        a. The FEATURE_MWB_TEMPLATES flag is RE-CHECKED as the very first
   *           operation (audit G4 — defence-in-depth so an operator flipping
   *           the flag OFF mid-flight, after the outer check but before the
   *           transaction commits, aborts cleanly with 404 rather than
   *           committing a clone the feature should forbid). isMwbTemplatesEnabled
   *           reads process.env fresh on every call, so the re-read observes a
   *           live flip with no per-request caching to defeat.
   *        b. A per-(masterProgramId, clientId) transaction-scoped advisory
   *           lock (pg_advisory_xact_lock) is acquired as the first DB op
   *           (audit G9 — REAL concurrency control). Concurrent identical
   *           clones (the mobile double-tap) block here until the winner
   *           commits; the lock is released automatically at commit/rollback.
   *        c. After the lock, an existing-clone probe runs. If a non-archived
   *           clone of this master already exists for this coach, the loser
   *           throws ConflictException (409) — exactly one clone is created,
   *           never two. Any P2002 unique violation racing past the probe is
   *           also surfaced as a typed ConflictException.
   *      A concurrent write to the source program still forces a Serializable
   *      abort (P2034) so the copy can never tear.
   *
   * Decision A invariants enforced here:
   *   - every cloned plan + exercise is copied by value (copyProgramPlans),
   *   - `cloned_from_plan_id` is set on each new plan to its source plan,
   *   - `is_template=false` on the program and all cloned children,
   *   - a FRESH program-level WorkoutProgramRevision (revision_index 0,
   *     cause='clone') is written and the clone's `head_revision_id` is
   *     pointed at it, so the clone starts from its own "v1" rather than
   *     inheriting the master's revision lineage.
   *
   * Foreign-coach (no reach to master) → 403. Foreign-tenant / missing master
   * → 404 (do not leak that the program exists). Flag OFF → 404.
   *
   * Returns the new program, its plans, and the fresh program revision. The
   * controller maps this to the typed CloneProgramResultDto.
   */
  async cloneProgramToClient(masterProgramId: string, clientId: string, coachId: string) {
    // (1) Flag gate FIRST — before any DB read — so the feature is genuinely
    // unreachable when OFF. 404 (NotFound), never 403, to hide its existence.
    if (!isMwbTemplatesEnabled()) {
      throw new NotFoundException('Master program not found');
    }
    await this.assertCoach(coachId);
    const master = await this.prisma.workoutProgram.findUnique({
      where: { id: masterProgramId },
    });
    if (!master) throw new NotFoundException('Master program not found');
    // The coach must own the master (or it must be a tenant_shared block they
    // can reach) AND have access to the target client.
    const { tenantId: actorTenantId, authorKind } = await this.actorTenant(coachId);
    const canReachMaster =
      master.owner_user_id === coachId ||
      (master.visibility === 'tenant_shared' && master.coach_id === actorTenantId);
    if (!canReachMaster) {
      // A program the coach cannot reach (foreign owner / foreign tenant) must
      // look NOT FOUND rather than forbidden — never leak that it exists
      // across a tenant boundary (BUILDER_BRIEF hard gate).
      throw new NotFoundException('Master program not found');
    }
    await this.assertSourceStaysInTenant(master, 'Master program not found');
    // (2) Sub-coach scope: head coach OR open SubCoachAssignment. Foreign
    // coach with no access, or an archived client → 403 (assertMayGiveTo).
    await this.assertMayGiveTo(coachId, clientId);

    // (3) Serializable transaction — a concurrent mutation of the source
    // program serialises against this read+copy and one side rolls back.
    return this.prisma.$transaction(
      async (tx) => {
        // (3a) AUDIT G4 — defence-in-depth flag re-check as the FIRST operation
        // inside the transaction. isMwbTemplatesEnabled reads process.env fresh
        // on every call, so an operator who flips FEATURE_MWB_TEMPLATES OFF
        // mid-flight (after the outer check at the top of this method but
        // before this transaction commits) is observed here and the whole
        // unit aborts with 404 — never committing a clone the feature forbids.
        if (!isMwbTemplatesEnabled()) {
          throw new NotFoundException('Master program not found');
        }
        // (3b) AUDIT G9 — REAL concurrency control. Acquire a transaction-scoped
        // advisory lock keyed on (masterProgramId, clientId) as the first DB
        // op. Two simultaneous identical clones (the mobile double-tap) cannot
        // both proceed: the loser blocks here until the winner commits and the
        // lock is released, then re-evaluates the existence probe below and
        // bows out with a typed 409. The lock is held for the transaction's
        // lifetime and released automatically at commit OR rollback. Keys are
        // bound as parameters (never interpolated) — no SQL injection surface.
        await tx.$executeRaw`SELECT pg_advisory_xact_lock(${ADVISORY_LOCK_NAMESPACE_MWB_CLONE}::int4, hashtext(${`${masterProgramId}:${clientId}`}))`;
        // (3c) Loser path — under the lock, a clone of this master by this
        // coach already exists, so the winner has already committed. Surface a
        // typed ConflictException (409) rather than silently creating a second
        // clone (R0: never a silent double-create).
        // S-MWB-2: the probe is keyed on the CLIENT (WorkoutProgram.client_id,
        // migration 20270223000000), not only the coach, so the same master
        // cloned for a second client is a new clone instead of a false 409.
        const existingClone = await tx.workoutProgram.findFirst({
          where: {
            cloned_from_id: masterProgramId,
            owner_user_id: coachId,
            client_id: clientId,
            is_template: false,
            archived_at: null,
          },
          select: { id: true },
        });
        if (existingClone) {
          throw new ConflictException('A clone of this program for this client already exists');
        }
        let program;
        try {
          program = await tx.workoutProgram.create({
            data: {
              coach_id: actorTenantId,
              owner_user_id: coachId,
              visibility: 'owner_only',
              name: nameForClient(master.name),
              description: master.description,
              weeks: master.weeks,
              days_per_week: master.days_per_week,
              is_template: false,
              cloned_from_id: masterProgramId,
              goal_tag: master.goal_tag,
              version: 1,
              client_id: clientId,
            },
          });
        } catch (err) {
          // P2002 unique-constraint violation: a racing winner that slipped
          // past the probe (e.g. if a unique key is added to the schema in a
          // later phase). P2034 serialization failure: under Serializable
          // isolation with the two clones on separate pool connections, the
          // losing transaction aborts here with a write-conflict/serialization
          // failure (Postgres 40001 -> Prisma P2034) rather than a probe hit.
          // Surface both as the same typed 409 the probe raises so the loser
          // receives a consistent ConflictException, never a leaked Prisma
          // error (-> raw HTTP 500). Mirrors the sibling concurrency-aware
          // service at src/scheduling/scheduling-session-lifecycle.service.ts:151.
          if (
            err instanceof Prisma.PrismaClientKnownRequestError &&
            (err.code === 'P2002' || err.code === 'P2034')
          ) {
            throw new ConflictException('A clone of this program for this client already exists');
          }
          throw err;
        }
        const plans = await this.copyProgramPlans(tx, master, program.id, {
          isTemplate: false,
          actingUserId: coachId,
          authorKind,
          cause: 'clone',
          coachId: actorTenantId,
        });
        // Decision A: fresh program-level revision so the clone starts at v1
        // (its own lineage), and head_revision_id points at it. Written inside
        // the same Serializable txn as the program + plans so the clone is
        // atomic — a partial clone (program with no head revision) can never
        // be observed.
        const programRevision = await tx.workoutProgramRevision.create({
          data: {
            program_id: program.id,
            revision_index: 0,
            structure_json: this.serialiseProgramStructure(program, plans),
            author_id: coachId,
            author_kind: authorKind,
            cause: 'clone',
          },
        });
        const programWithHead = await tx.workoutProgram.update({
          where: { id: program.id },
          data: { head_revision_id: programRevision.id },
        });
        return { program: programWithHead, plans, programRevision };
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );
  }

  /**
   * MWB-2 (§3.3) typed facade over cloneProgramToClient for the
   * clone-to-client HTTP surface. Runs the full clone (flag gate → scope →
   * Serializable txn) and projects the result onto the explicit
   * CloneProgramResultDto shape (R68: no `unknown`/`any` leaks across the API
   * boundary). The plan ids are returned in (week_index, day_index) order as
   * produced by copyProgramPlans.
   */
  async cloneProgramToClientResult(
    masterProgramId: string,
    clientId: string,
    coachId: string,
  ): Promise<CloneProgramResultDto> {
    const { program, plans, programRevision } = await this.cloneProgramToClient(
      masterProgramId,
      clientId,
      coachId,
    );
    return {
      program_id: program.id,
      cloned_from_id: program.cloned_from_id ?? masterProgramId,
      is_template: program.is_template,
      head_revision_id: programRevision.id,
      plan_ids: plans.map((p) => p.id),
    };
  }

  /**
   * Frozen structural snapshot of a freshly-cloned program: its week/day
   * layout plus the ordered ids of the plans that make it up. Stored as the
   * `structure_json` of the program-level WorkoutProgramRevision (§5) so the
   * clone's "v1" revision records exactly which plans composed it at clone
   * time — the anchor for later program-level undo / history.
   */
  private serialiseProgramStructure(
    program: {
      id: string;
      weeks: number;
      days_per_week: number;
      cloned_from_id: string | null;
    },
    plans: Array<{ id: string }>,
  ): Prisma.InputJsonValue {
    return {
      program_id: program.id,
      weeks: program.weeks,
      days_per_week: program.days_per_week,
      cloned_from_id: program.cloned_from_id ?? null,
      plan_ids: plans.map((p) => p.id),
    } as unknown as Prisma.InputJsonValue;
  }

  /**
   * MWB-1 (§3.4) — program-level assignment fan-out. Assigns every plan in
   * `programId` to `dto.client_id`, scheduling each plan's `scheduled_for`
   * by its (week_index, day_index) offset from `dto.start_date`. A single
   * idempotency key (header) covers the whole fan-out: the key is claimed
   * once and all N assignment rows + snapshots are emitted in one
   * transaction, so a retry replays the cached batch rather than
   * double-assigning.
   */
  async assignProgramToClient(
    coachId: string,
    programId: string,
    dto: AssignProgramDto,
    idempotencyKey?: string | null,
  ) {
    // Owner 4: the source and client checks run before the ledger, so a saved
    // key replays only while both are still this coach's.
    await this.assertCoach(coachId);
    const program = await this.prisma.workoutProgram.findUnique({
      where: { id: programId },
      select: { id: true, owner_user_id: true, coach_id: true, visibility: true },
    });
    if (!program) throw new NotFoundException('Program not found');
    const { tenantId: actorTenantId } = await this.actorTenant(coachId);
    const canReach =
      program.owner_user_id === coachId ||
      (program.visibility === 'tenant_shared' && program.coach_id === actorTenantId);
    if (!canReach) throw new ForbiddenException('You cannot assign this program');
    await this.assertSourceStaysInTenant(program, 'Program not found');
    await this.assertMayGiveTo(coachId, dto.client_id);
    return this.withIdempotency(
      coachId,
      `workout-builder:assignProgram:${programId}`,
      idempotencyKey,
      async () => {
        const plans = await this.prisma.workoutPlan.findMany({
          where: programDaysWhere(program),
          orderBy: [{ week_index: 'asc' }, { day_index: 'asc' }],
          select: { id: true, week_index: true, day_index: true },
        });
        if (plans.length === 0) {
          throw new BadRequestException('Program has no plans to assign');
        }

        const created = await this.prisma.$transaction((tx) =>
          this.fanOutProgramPlans(
            tx,
            plans,
            coachId,
            dto.client_id,
            dto.start_date,
            dto.scheduled_time,
          ),
        );

        // One push for the whole program (avoid N notifications).
        this.emitAssignmentPush(dto.client_id, created[0].id, plans[0].id);
        return { assignments: created };
      },
      (cached) => cached.assignments.map((row) => row.id),
    );
  }

  /**
   * Program fan-out inside the CALLER's transaction: one assignment row and
   * one frozen snapshot per live plan of `programId`, scheduled from
   * `startDate`. No idempotency ledger and no push: the caller owns the
   * tenancy checks and the exactly-once guarantee (its own fence), and calls
   * `notifyProgramAssigned` only AFTER its transaction commits. Used by
   * onboarding completion so the assignment is written under the onboarding
   * claim fence and is never visible for a stale attempt (#607 A607-2-R1).
   */
  async writeProgramAssignmentsInTx(
    tx: Prisma.TransactionClient,
    coachId: string,
    programId: string,
    clientId: string,
    startDate: string,
  ): Promise<{ assignments: Array<{ id: string }>; first_plan_id: string }> {
    const plans = await tx.workoutPlan.findMany({
      where: { program_id: programId, archived_at: null },
      orderBy: [{ week_index: 'asc' }, { day_index: 'asc' }],
      select: { id: true, week_index: true, day_index: true },
    });
    if (plans.length === 0) {
      throw new BadRequestException('Program has no plans to assign');
    }
    const assignments = await this.fanOutProgramPlans(tx, plans, coachId, clientId, startDate);
    return { assignments, first_plan_id: plans[0].id };
  }

  /** WORKOUT_ASSIGNED push for a committed program fan-out (fire-and-forget). */
  notifyProgramAssigned(clientId: string, assignmentId: string, workoutPlanId: string): void {
    this.emitAssignmentPush(clientId, assignmentId, workoutPlanId);
  }

  /**
   * B-AIASSIGN-125: the same fan-out for an explicit list of plans that are
   * not rows of one WorkoutProgram (Coach AI approve creates one plan per AI
   * day). `week_index` / `day_index` are 0-based offsets; `client_note`, when
   * set, is that day's coach note to the client (AI-WEEK-NOTE-BE: the draft's
   * week note). Runs inside the caller's transaction; the caller owns the
   * tenancy check, the exactly-once fence and the push (`notifyProgramAssigned`
   * after commit).
   */
  async writePlanAssignmentsInTx(
    tx: Prisma.TransactionClient,
    coachId: string,
    clientId: string,
    plans: Array<{ id: string; week_index: number; day_index: number; client_note?: string }>,
    startDate: string,
  ): Promise<Array<{ id: string }>> {
    if (plans.length === 0) {
      throw new BadRequestException('Program has no plans to assign');
    }
    return this.fanOutProgramPlans(tx, plans, coachId, clientId, startDate);
  }

  /** Shared by assignProgramToClient and writeProgramAssignmentsInTx; every day gets `scheduledTime` (C2-C0). */
  private async fanOutProgramPlans(
    tx: Prisma.TransactionClient,
    plans: Array<{
      id: string;
      week_index: number | null;
      day_index: number | null;
      client_note?: string;
    }>,
    coachId: string,
    clientId: string,
    startDateIso: string,
    scheduledTime: string | null = null,
  ): Promise<Array<{ id: string }>> {
    const startDate = new Date(startDateIso);
    const DAY_MS = 24 * 60 * 60 * 1000;
    const out: Array<{ id: string }> = [];
    for (const plan of plans) {
      // Offset = full weeks (7 days each) + day-of-week within the week.
      const offsetDays = (plan.week_index ?? 0) * 7 + (plan.day_index ?? 0);
      const scheduledFor = new Date(startDate.getTime() + offsetDays * DAY_MS);
      const source = await this.readPlanToGive(tx, plan.id);
      // The text the caller brings (the AI week note) goes before the workout's own.
      const client_note = plan.client_note || source.day_note;
      const assignment = await tx.clientWorkoutAssignment.create({
        data: {
          workout_plan_id: plan.id,
          client_id: clientId,
          assigned_by_coach_id: coachId,
          scheduled_for: scheduledFor,
          scheduled_time: scheduledTime,
          ...(client_note ? { client_note } : {}),
        },
      });
      await this.writeAssignmentSnapshot(tx, assignment.id, source);
      out.push({ id: assignment.id });
    }
    return out;
  }

  // ─── MWB-1: snapshot helpers (§3.3) ───────────────────────────────────────

  /**
   * Client read-path presenter. When the assignment carries a snapshot
   * (MWB-1, §3.3) the returned `exercises` come from the frozen
   * `exercises_json` — immune to later edits of the source plan. When there
   * is no snapshot (pre-MWB-1 assignment) we fall back to the live
   * workout_plan.exercises join, preserving the exact legacy shape. A
   * `snapshot_source` flag is added so callers can tell which path was used
   * without changing the existing fields.
   *
   * `roman_adjusted_sets` (B-ROMANADJ-125): the set counts a coach approved
   * from Roman's Action Queue for this assignment, by exercise `order`. The
   * client app overlays them on `workout_plan.exercises`, so the client trains
   * the approved sets while the coach's live plan edits stay visible. The raw
   * proposal rows (signals, Roman's coach-facing text) never leave the server.
   * PLAN-DAYS: `coach_changes` says what a coach changed on this one day, or
   * null; the column behind it, with the earlier versions, never leaves either.
   */
  private presentAssignment<
    T extends {
      id: string;
      snapshot?: { exercises_json: unknown; coach_edits_json?: unknown } | null;
      workout_plan?: { exercises?: unknown[] } | null;
      adjustment_proposals?: readonly AppliedAdjustmentRow[];
    },
  >(
    assignment: T,
  ): Omit<T, 'adjustment_proposals'> & {
    exercises: unknown[];
    snapshot_source: boolean;
    roman_adjusted_sets: RomanAdjustedSet[];
    coach_changes: CoachChanges | null;
  } {
    const { adjustment_proposals: applied, ...rest } = assignment;
    const roman_adjusted_sets = romanAdjustedSets(applied);
    const { coach_edits_json: column, ...copy } = assignment.snapshot ?? {};
    const rows = parseAssignmentRows(assignment.snapshot?.exercises_json);
    const edits = readEdits(column, assignment.id);
    return {
      ...rest,
      snapshot: assignment.snapshot && copy,
      exercises: visibleAssignmentExercises(assignment),
      snapshot_source: !!assignment.snapshot,
      roman_adjusted_sets,
      coach_changes: coachChanges(rows, edits, roman_adjusted_sets),
    };
  }

  // ─── Roman approve-to-adjust: one client's set counts (§3.3 snapshot) ─────

  /**
   * The prescription ONE client will actually train for `assignmentId`: the
   * assignment's frozen snapshot (MWB-1). A legacy assignment without a
   * snapshot gets one first, so an adjustment never edits the shared plan
   * other clients are assigned to. `fingerprint` is a sha256 of the ordered
   * exercise rows: the optimistic-concurrency token an adjustment must
   * present to write.
   */
  async readAssignmentPrescription(
    tx: Prisma.TransactionClient,
    assignmentId: string,
  ): Promise<
    | { ok: false; reason: 'not_found' | 'started' }
    | {
        ok: true;
        client_id: string;
        workout_plan_id: string;
        scheduled_for: Date;
        plan_name: string;
        exercises: AssignmentExerciseRow[];
        fingerprint: string;
      }
  > {
    const a = await tx.clientWorkoutAssignment.findUnique({
      where: { id: assignmentId },
      select: {
        id: true,
        client_id: true,
        workout_plan_id: true,
        scheduled_for: true,
        started_at: true,
        completed_at: true,
        snapshot: { select: { plan_name: true, exercises_json: true } },
      },
    });
    if (!a) return { ok: false, reason: 'not_found' };
    if (a.started_at || a.completed_at) return { ok: false, reason: 'started' };
    let snap = a.snapshot;
    if (!snap) {
      await this.writeAssignmentSnapshot(tx, a.id, a.workout_plan_id);
      snap = await tx.clientWorkoutAssignmentSnapshot.findUnique({
        where: { assignment_id: a.id },
        select: { plan_name: true, exercises_json: true },
      });
      if (!snap) return { ok: false, reason: 'not_found' };
    }
    const exercises = parseAssignmentRows(snap.exercises_json);
    return {
      ok: true,
      client_id: a.client_id,
      workout_plan_id: a.workout_plan_id,
      scheduled_for: a.scheduled_for,
      plan_name: snap.plan_name,
      exercises,
      fingerprint: fingerprintAssignmentRows(exercises),
    };
  }

  /**
   * Write new set counts into ONE assignment's snapshot, only if the client
   * has not started it and nobody changed it since `expectedFingerprint` was
   * read. Reps, load, rest, order and notes are never touched here. Runs in
   * the caller's transaction so the proposal decision and the write commit
   * (or roll back) together.
   */
  async replaceAssignmentSets(
    tx: Prisma.TransactionClient,
    assignmentId: string,
    opts: { expectedFingerprint: string; sets: ReadonlyMap<number, number> },
  ): Promise<
    | { ok: false; reason: 'not_found' | 'started' | 'changed' | 'invalid' }
    | {
        ok: true;
        before: AssignmentExerciseRow[];
        after: AssignmentExerciseRow[];
        fingerprint: string;
      }
  > {
    // A coach's change of the day takes the same row first: read after it, or this write would undo it.
    await tx.$queryRaw`
      SELECT "id" FROM "ClientWorkoutAssignment"
      WHERE "id" = ${assignmentId}
      ORDER BY "id" FOR UPDATE`;
    const cur = await this.readAssignmentPrescription(tx, assignmentId);
    if (!cur.ok) return cur;
    if (cur.fingerprint !== opts.expectedFingerprint) return { ok: false, reason: 'changed' };
    const orders = new Set(cur.exercises.map((e) => e.order));
    for (const [order, sets] of opts.sets) {
      if (!orders.has(order) || !Number.isInteger(sets) || sets < 1 || sets > 20) {
        return { ok: false, reason: 'invalid' };
      }
    }
    const after = cur.exercises.map((e) => ({ ...e, sets: opts.sets.get(e.order) ?? e.sets }));
    await tx.clientWorkoutAssignmentSnapshot.update({
      where: { assignment_id: assignmentId },
      data: { exercises_json: this.serialiseExerciseRows(after) },
    });
    return {
      ok: true,
      before: cur.exercises,
      after,
      fingerprint: fingerprintAssignmentRows(after),
    };
  }

  /** B-REV0-126: append a 'manual_edit' revision snapshotting the rows just saved and point the plan's head at it. */
  private async recordSavedRevision(
    tx: Prisma.TransactionClient,
    planId: string,
    authorId: string,
    rows: UpsertExerciseRowDto[],
  ): Promise<void> {
    const plan = await tx.workoutPlan.findUnique({ where: { id: planId } });
    if (!plan) throw new NotFoundException('Workout plan not found');
    const last = await tx.workoutPlanRevision.findFirst({
      where: { workout_plan_id: planId },
      orderBy: { revision_index: 'desc' },
      select: { revision_index: true },
    });
    const revision = await tx.workoutPlanRevision.create({
      data: {
        workout_plan_id: planId,
        revision_index: (last?.revision_index ?? -1) + 1,
        exercises_json: this.serialiseExerciseRows(
          rows.map((r) => ({
            exercise_external_id: r.exercise_external_id,
            order: r.order,
            sets: r.sets,
            reps_or_duration_seconds: r.reps_or_duration_seconds,
            weight_lbs: r.weight_lbs ?? null,
            rest_seconds: r.rest_seconds ?? null,
            superset_group_id: r.superset_group_id ?? null,
            notes: r.notes ?? null,
            alternative_external_ids: alternativesOf(r),
            unit: unitOf(r),
          })),
        ),
        plan_meta_json: planMetaJson(plan),
        author_id: authorId,
        author_kind: 'coach',
        cause: 'manual_edit',
      },
    });
    await tx.workoutPlan.update({
      where: { id: planId },
      data: { head_revision_id: revision.id, version: { increment: 1 } },
    });
  }

  /**
   * Frozen, ordered representation of a plan's live exercise rows, used as the
   * `exercises_json` payload of a ClientWorkoutAssignmentSnapshot. Field set
   * mirrors WorkoutPlanExercise so the client read path can render a snapshot
   * exactly like a live join.
   */
  private serialiseExerciseRows(
    rows: Array<{
      exercise_external_id: string;
      order: number;
      sets: number;
      reps_or_duration_seconds: number;
      weight_lbs: number | null;
      rest_seconds: number | null;
      superset_group_id: string | null;
      notes?: string | null;
      alternative_external_ids?: string[];
      unit?: string;
    }>,
  ): Prisma.InputJsonValue {
    return rows
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((r) => ({
        exercise_external_id: r.exercise_external_id,
        order: r.order,
        sets: r.sets,
        reps_or_duration_seconds: r.reps_or_duration_seconds,
        weight_lbs: r.weight_lbs ?? null,
        rest_seconds: r.rest_seconds ?? null,
        superset_group_id: r.superset_group_id ?? null,
        notes: r.notes ?? null,
        alternative_external_ids: alternativesOf(r),
        unit: unitOf(r),
      })) as unknown as Prisma.InputJsonValue;
  }

  /**
   * BUILDER-NOTE-BE: a workout as a client's day takes it. A new day reads it
   * before it is written, for the coach's note, and hands it on to
   * writeAssignmentSnapshot, so the workout is still read once per day.
   */
  private async readPlanOfADay(tx: Prisma.TransactionClient, planId: string): Promise<PlanOfADay> {
    const plan = await tx.workoutPlan.findUnique({
      where: { id: planId },
      select: PLAN_OF_A_DAY,
    });
    if (!plan) throw new NotFoundException('Workout plan not found');
    return plan;
  }

  /**
   * The same read for a new day, once a save of the workout that is still being written is through. It is the lock the
   * insert of the day takes on this row anyway, taken before the read: else the day would freeze the state before that save.
   */
  private async readPlanToGive(tx: Prisma.TransactionClient, planId: string): Promise<PlanOfADay> {
    await tx.$executeRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${planId} FOR KEY SHARE`;
    return this.readPlanOfADay(tx, planId);
  }

  /**
   * PLAN-DAYS-MOVE-BE: one of the coach's saved workouts for a new day, held and read as above, with the version its
   * numbers belong to. What is not in the coach's own list is not there, whoever has it.
   */
  async readSavedToGive(tx: Prisma.TransactionClient, coachId: string, planId: string) {
    await tx.$executeRaw`SELECT 1 FROM "WorkoutPlan" WHERE "id" = ${planId} FOR KEY SHARE`;
    const plan = await tx.workoutPlan.findFirst({
      where: { id: planId, ...savedWorkoutsWhere(coachId) },
      select: { ...PLAN_OF_A_DAY, head_revision_id: true },
    });
    if (plan) return plan;
    const message = 'That saved workout is no longer in your library.';
    throw new NotFoundException({ code: 'saved_workout_not_found', message });
  }

  /**
   * Take an immutable point-in-time snapshot of a plan and attach it to
   * `assignmentId`, inside the caller's transaction (`tx`). Takes the plan +
   * its live (non-archived) exercise rows, or reads them by its id, and writes one
   * ClientWorkoutAssignmentSnapshot row. Idempotent at the schema layer via
   * the @unique(assignment_id): a second call for the same assignment is a
   * no-op (we upsert-by-skip). See spec §3.3. `kept`: of a day that was taken off.
   */
  async writeAssignmentSnapshot(
    tx: Prisma.TransactionClient,
    assignmentId: string,
    from: string | PlanOfADay,
    kept?: KeptExercises,
  ): Promise<void> {
    const plan = typeof from === 'string' ? await this.readPlanOfADay(tx, from) : from;
    // @unique(assignment_id) means a re-emit would P2002; guard with a
    // pre-check so a retried fan-out (same assignment) is a clean no-op.
    const existing = await tx.clientWorkoutAssignmentSnapshot.findUnique({
      where: { assignment_id: assignmentId },
      select: { id: true },
    });
    if (existing) return;
    const rows = kept && !isStillThePlan(kept, plan) ? kept.rows : undefined;
    await tx.clientWorkoutAssignmentSnapshot.create({
      data: {
        assignment_id: assignmentId,
        plan_name: plan.name,
        plan_type: plan.type,
        exercises_json: this.serialiseExerciseRows(rows ?? plan.exercises),
        source_plan_id: plan.id,
        source_version: (rows && kept?.version) ?? plan.version,
      },
    });
  }

  /**
   * Fire-and-forget WORKOUT_ASSIGNED push for a coach-driven assignment
   * (§3.3 gap (i)). Mirrors AssignWorkoutMaterializer's notification so the
   * human and AI assign paths behave identically. Never throws: the
   * assignment row is authoritative, a push failure must not roll it back.
   */
  private emitAssignmentPush(clientId: string, assignmentId: string, workoutPlanId: string): void {
    if (!this.notifications) return;
    const notifications = this.notifications;
    const body = 'Your coach assigned a new workout.';
    const deepLink = `tgp://workouts/${assignmentId}`;
    // Kept as written: test/ls-1186r2-independent-contract.spec.ts reads the sendPush call below as text.
    // prettier-ignore
    void notifications
      .createNotification({
        user_id: clientId,
        kind: NotificationKind.WORKOUT_ASSIGNED,
        body,
        deep_link: deepLink,
        channel: 'push',
        payload: { assignmentId, workoutPlanId },
      })
      // FU-WORKLOG-126: createNotification only writes the inbox row; it
      // never reached the phone, so a client was not told a workout was
      // assigned. sendPush queues the device push (lock-screen copy, the
      // client's push preferences) and opens the Workouts tab on tap.
      .then(() => notifications.sendPush({ user_id: clientId, kind: NotificationKind.WORKOUT_ASSIGNED, body, deep_link: deepLink }))
      .catch((err) => {
        this.logger.warn(
          `WorkoutBuilderService: workout-assigned push failed (assignment ${assignmentId} still authoritative): ${(err as Error).message}`,
        );
      });
  }
}

/** PLAN-DAYS: the frozen copy for a client's read, field by field. presentAssignment sends coach_changes for the last. */
const CLIENT_SNAPSHOT = {
  select: {
    id: true,
    assignment_id: true,
    plan_name: true,
    plan_type: true,
    exercises_json: true,
    source_plan_id: true,
    source_version: true,
    created_at: true,
    coach_edits_json: true,
  },
} satisfies Prisma.ClientWorkoutAssignment$snapshotArgs;

/**
 * Roman approve-to-adjust rows that changed what the client trains: approved
 * as proposed or edited by the coach. Undone, dismissed, expired and pending
 * proposals are not applied, so they are not read.
 */
export const ROMAN_APPLIED_PROPOSALS = {
  where: { status: { in: ['approved', 'edited'] } },
  select: { applied_change: true, decided_at: true },
  orderBy: { decided_at: 'asc' },
} satisfies Prisma.ClientWorkoutAssignment$adjustment_proposalsArgs;

export interface AppliedAdjustmentRow {
  applied_change: Prisma.JsonValue | null;
  decided_at: Date | null;
}

/** One exercise's coach-approved set count, keyed by the exercise `order`. */
export interface RomanAdjustedSet {
  order: number;
  sets: number;
  /** C1V2-C1: the set count before the coach's first change; null on an older row without it. */
  sets_before: number | null;
  /** C1V2-C1: the coach's reason for the client, from the latest change; null when none was given. */
  client_reason: string | null;
}

/**
 * Set counts the coach approved for one assignment, from the applied change of
 * each approved or edited proposal. Only exercises whose sets actually changed
 * are listed; when two decisions touch the same exercise the later one wins.
 * Malformed rows are skipped. Empty when nothing was applied.
 */
export function romanAdjustedSets(
  rows: readonly AppliedAdjustmentRow[] | undefined,
): RomanAdjustedSet[] {
  const byOrder = new Map<number, RomanAdjustedSet>();
  const ordered = [...(rows ?? [])].sort(
    (a, b) => (a.decided_at?.getTime() ?? 0) - (b.decided_at?.getTime() ?? 0),
  );
  for (const row of ordered) {
    const change = row.applied_change;
    if (!change || typeof change !== 'object' || Array.isArray(change)) continue;
    const { exercises, client_reason: reason } = change as Record<string, unknown>;
    if (!Array.isArray(exercises)) continue;
    const client_reason = typeof reason === 'string' && reason.trim() ? reason.trim() : null;
    for (const x of exercises) {
      if (!x || typeof x !== 'object') continue;
      const e = x as Record<string, unknown>;
      const { order, sets_before: before, sets_after: after } = e;
      if (typeof order !== 'number' || !Number.isInteger(order)) continue;
      if (typeof after !== 'number' || !Number.isInteger(after) || after < 1) continue;
      if (after === before) continue;
      const sets_before = typeof before === 'number' && Number.isInteger(before) ? before : null;
      byOrder.set(order, {
        order,
        sets: after,
        sets_before: byOrder.get(order)?.sets_before ?? sets_before,
        client_reason,
      });
    }
  }
  return [...byOrder.values()]
    .filter((r) => r.sets !== r.sets_before)
    .sort((a, b) => a.order - b.order);
}

export { type AssignmentExerciseRow, parseAssignmentRows };

/** sha256 over the ordered rows: the optimistic-concurrency token. */
export function fingerprintAssignmentRows(rows: readonly AssignmentExerciseRow[]): string {
  const canon = [...rows]
    .sort((a, b) => a.order - b.order)
    .map((r) => [
      r.order,
      r.exercise_external_id,
      r.sets,
      r.reps_or_duration_seconds,
      r.weight_lbs,
      r.rest_seconds,
      r.superset_group_id,
      r.notes,
    ]);
  return createHash('sha256').update(JSON.stringify(canon)).digest('hex');
}
