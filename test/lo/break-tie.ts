// @ts-nocheck
/**
 * WorkoutBuilderAutosaveService — MWB-3 autosave + real-undo domain logic
 * (MASTER_WORKOUT_BUILDER_SPEC.md §5 real undo, §6 autosave).
 *
 * Responsibilities:
 *   - PATCH /workout-plans/:planId/autosave  -> applyAutosave()
 *   - POST  /workout-plans/:planId/undo      -> applyUndo()
 *   - pruneRevisionsForPlan() — used by the revision-prune cron (operator
 *     decision C: keep 30 newest, never the head, never < 24h old).
 *
 * INVARIANTS (R0 — decacorn quality, no stubs, no silent failures):
 *   - FEATURE_MWB_AUTOSAVE_UNDO is re-checked as the FIRST op inside every
 *     Serializable transaction (defence-in-depth atop the controller guard), so
 *     an operator who flips the flag OFF mid-flight aborts the unit with 404 —
 *     never committing a write the feature forbids.
 *   - Optimistic concurrency: a `SELECT … FOR UPDATE` on the plan row plus a
 *     `base_revision_index === head.revision_index` assert. A stale token => a
 *     typed 409 carrying the current head index + a freshly-rotated lock_token.
 *   - Serializable isolation; a Postgres 40001 (Prisma P2034) write-conflict is
 *     coerced to ConflictException('autosave_conflict_retry') — never a leaked
 *     Prisma error (raw HTTP 500). Mirrors cloneProgramToClient's P2034 posture.
 *   - The revision row's exercises_json is the FULL post-ops ordered snapshot,
 *     so undo can restore any point without replaying diffs.
 *
 * Authorisation is owner- and visibility-based (OR-112-18): a library master's
 * day is editable only by the coach who made the program; a client copy by the
 * tenant head coach or a team sub-coach who holds that client; a standalone
 * plan by its own coach. See authorisePlanAccess for the full table. (Note:
 * assertCanAccessClient is the WRONG gate for the plan itself — it expects a
 * CLIENT/student id, not the coach FK that a WorkoutPlan carries.)
 */

import {
  BadRequestException,
  ConflictException,
  ForbiddenException,
  Injectable,
  NotFoundException,
  OnModuleInit,
} from '@nestjs/common';
import { Prisma } from '@prisma/client';
import { PrismaService } from '../../src/prisma.service';
import { AnalyticsService } from '../../src/analytics/analytics.service';
import { Events } from '../../src/analytics/events';
import { SubCoachScopeService } from '../../src/sub-coach/sub-coach-scope.service';
import { WorkoutBuilderService } from '../../src/workout-builder/workout-builder.service';
import { isMwbAutosaveUndoEnabled } from '../../src/workout-builder/workout-builder-autosave.feature';
import { planStaysInTenantWhere } from '../../src/workout-builder/tenant-clients';
import {
  alternativesOf,
  planMetaJson,
  unitOf,
  type PlanExerciseUnitValue,
} from '../../src/workout-builder/plan-exercise-fields';
import {
  buildRevisionList,
  parseRevisionsLimit,
  type RevisionListItem,
} from '../../src/workout-builder/workout-plan-revision-summary';
import { assertLockTokenSecretConfigured, computeLockToken } from '../../src/workout-builder/lock-token.helper';
import {
  AUTOSAVE_OPS_MAX_BYTES,
  AutosaveBatchInput,
  AutosaveBatchSchema,
  AutosaveCause,
  AutosaveConflictDto,
  AutosaveOpInput,
  AutosaveResponseDto,
  UndoHeadMovedDto,
  UndoRequestInput,
  UndoRequestSchema,
  UndoResponseDto,
  UpsertExerciseRowInput,
} from '../../src/workout-builder/workout-builder-autosave.dto';

/**
 * OR-112-18 (S-MWB-4): stable machine codes + copy for the autosave / undo
 * owner and visibility gate (see authorisePlanAccess).
 */
export const PLAN_CODE_PROGRAM_READ_ONLY = 'program_read_only';
export const PLAN_CODE_ACCESS_DENIED = 'plan_access_denied';
export const PLAN_CODE_CLIENT_NOT_ASSIGNED = 'client_not_assigned';
export const PLAN_CODE_NOT_YOURS = 'plan_not_yours';
export const PROGRAM_READ_ONLY_MESSAGE =
  'This program belongs to another coach on your team. Duplicate it to make your own copy.';
export const PLAN_ACCESS_DENIED_MESSAGE =
  'This workout is not shared with you, so changes cannot be saved. Ask the coach who made it to share it with your team.';
export const CLIENT_NOT_ASSIGNED_MESSAGE =
  'This client is not assigned to you, so changes to their program cannot be saved. Ask your head coach to assign the client to you.';
export const PLAN_NOT_YOURS_MESSAGE =
  'This workout belongs to your head coach, so changes cannot be saved. Ask them to add it to a program shared with the team, or build your own.';

/** author_kind written onto a revision row (mirrors the schema comment). */
export type AuthorKind = 'coach' | 'sub_coach' | 'ai';

/** Operator decision C (spec §5.2): keep at most this many revisions per plan. */
export const REVISION_RETENTION_LIMIT = 30;

/**
 * Safety net (spec §5.2): never prune a revision younger than this, even if the
 * plan exceeds the retention limit — protects against a rapid-fire burst of
 * autosaves being GC'd before the client can undo through them.
 */
export const REVISION_PRUNE_MIN_AGE_MS = 24 * 60 * 60 * 1000; // 24h

/**
 * Frozen, ordered exercise-row shape stored in WorkoutPlanRevision.exercises_json.
 * Field set mirrors WorkoutPlanExercise + the serialiseExerciseRows projection on
 * WorkoutBuilderService so a revision snapshot round-trips a live plan exactly.
 */
interface RevisionExerciseRow {
  exercise_external_id: string;
  order: number;
  sets: number;
  reps_or_duration_seconds: number;
  weight_lbs: number | null;
  rest_seconds: number | null;
  superset_group_id: string | null;
  notes: string | null;
  alternative_external_ids?: string[];
  /** TIMED-SETS-BE: reps or seconds; absent (an older snapshot or an edit without one) reads reps. */
  unit?: PlanExerciseUnitValue;
}

/** Identity of the acting principal, resolved by the controller from the JWT. */
export interface AutosaveActor {
  /** JWT subject (req.user.id). Authorisation + author_id provenance. */
  userId: string;
  /**
   * True when the call originates from an AI apply path (author_kind='ai').
   * MWB-3's HTTP surface is coach-driven, so this is false for both endpoints;
   * the field exists so a future internal AI caller (MWB-5) writes the correct
   * provenance through the same helper without a second write path. The unit
   * matrix (#11) pins all three author_kind values through resolveAuthorKind().
   */
  isAi?: boolean;
}

/** What an undo puts back on the plan's row; the note always, as text or as none. */
type RestoredPlanMeta = { day_note: string | null } & Pick<
  Prisma.WorkoutPlanUpdateInput,
  'name' | 'type' | 'duration_estimate_minutes'
>;

@Injectable()
export class WorkoutBuilderAutosaveService implements OnModuleInit {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workoutBuilder: WorkoutBuilderService,
    // @Global AnalyticsModule provides this; used by the prune cron telemetry.
    // Not @Optional — the module always has it in the DI graph. The wrapper is
    // itself a no-op when POSTHOG_KEY is unset, so tests need no PostHog.
    private readonly analytics: AnalyticsService,
    // MWB-1 SubCoachModule (@Global, imported by WorkoutBuilderModule) provides
    // this. Used by authorisePlanAccess to resolve a sub-coach's head coach id
    // and compare it to the plan's coach_id — the correct plan-ownership gate.
    private readonly subCoachScope: SubCoachScopeService,
  ) {}

  /**
   * Bootstrap-time config validation (R0 — fail fast, never silently default).
   * When FEATURE_MWB_AUTOSAVE_UNDO is ON, the optimistic-lock token cannot be
   * derived without MWB_AUTOSAVE_LOCK_TOKEN_SECRET; an absent secret would make
   * every token forgeable under a predictable empty key. We assert the secret
   * is present at module init so a misconfigured deploy crashes on boot rather
   * than minting worthless tokens at request time. When the flag is OFF the
   * token path is never reached, so the secret is not required.
   */
  onModuleInit(): void {
    if (isMwbAutosaveUndoEnabled()) {
      assertLockTokenSecretConfigured();
    }
  }

  // ─── Public: revision history (AIB-4, read-only) ───────────────────────────

  /**
   * Newest-first revision list for the builder's History sheet. Read-only and
   * tenant-scoped through the same owner/visibility gate as autosave and undo
   * (authorisePlanAccess), so a foreign coach gets 403 and an unknown plan 404
   * before any revision row is read. One extra older row is fetched only to
   * summarise the oldest listed revision; it is never returned.
   */
  async listRevisions(
    planId: string,
    actor: AutosaveActor,
    limitRaw: unknown,
  ): Promise<RevisionListItem[]> {
    if (!isMwbAutosaveUndoEnabled()) {
      throw new NotFoundException('Workout plan not found');
    }
    await this.authorisePlanAccess(planId, actor.userId);
    const limit = parseRevisionsLimit(limitRaw);
    const rows = await this.prisma.workoutPlanRevision.findMany({
      where: { workout_plan_id: planId },
      orderBy: { revision_index: 'desc' },
      take: limit + 1,
      select: {
        revision_index: true,
        author_kind: true,
        cause: true,
        created_at: true,
        exercises_json: true,
      },
    });
    return buildRevisionList(rows, limit);
  }

  // ─── Public: autosave (spec §6.2) ──────────────────────────────────────────

  /**
   * Apply a batch of diff ops to `planId` and commit a new head revision.
   *
   * Validates the raw body (zod), authorises the actor against the plan's
   * owning client (sub-coach scope), then runs a Serializable transaction:
   * lock the plan, assert the optimistic-concurrency token, apply ops to the
   * live rows, write the full post-ops snapshot as revision head+1, advance the
   * head pointer + bump version, and return a freshly-rotated lock_token.
   */
  async applyAutosave(
    planId: string,
    actor: AutosaveActor,
    rawBody: unknown,
  ): Promise<AutosaveResponseDto> {
    if (!isMwbAutosaveUndoEnabled()) {
      // Defence-in-depth: the controller guard already 404s, but an internal
      // caller must hit the same wall. 404 (not 403) hides the feature.
      throw new NotFoundException(`Cannot PATCH /workout-plans/${planId}/autosave`);
    }
    const body: AutosaveBatchInput = this.parse(AutosaveBatchSchema, rawBody);
    this.assertOpsByteBudget(body.ops);

    const authorKind = await this.resolveAuthorKind(actor);
    // Authorise BEFORE the transaction: read the plan's owning client and run
    // the MWB-1 §7.2 access gate (head coach OR open sub-coach). A non-existent
    // plan is a 404; out-of-scope is a 403 — identical to clone-to-client.
    await this.authorisePlanAccess(planId, actor.userId);

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          // (a) Flag re-check as the first DB-adjacent op (mirrors clone path).
          if (!isMwbAutosaveUndoEnabled()) {
            throw new NotFoundException(`Cannot PATCH /workout-plans/${planId}/autosave`);
          }
          // (b) Lock the plan row + load its current head index + version.
          // FOR UPDATE so two concurrent autosaves serialise on the same row.
          const locked = await this.lockPlanAndHead(tx, planId);

          // (c) Optimistic-lock token assert. The token is a deterministic HMAC
          // of the plan's PERSISTED state (planId, version, head_revision_id);
          // re-derive the expected token and reject a stale client token with a
          // typed 409 BEFORE mutating any row. Issue a fresh token (derived from
          // the CURRENT state) so the client can rebase and retry.
          const expectedToken = computeLockToken(planId, locked.version, locked.headRevisionId);
          // B-MWB409: `code` keys the filter's allowlist, so the head index and
          // token reach the HTTP body (src/filters/error-details.ts).
          if (body.lock_token !== expectedToken) {
            const conflict: AutosaveConflictDto = {
              code: 'autosave_lock_stale',
              error: 'autosave_lock_stale',
              head_revision_index: locked.headIndex,
              lock_token: expectedToken,
            };
            throw new ConflictException(conflict);
          }

          // (c.2) Base-index assert (kept). A stale base index => 409 with the
          // current head index + a fresh lock_token so the client rebases.
          if (body.base_revision_index !== locked.headIndex) {
            const conflict: AutosaveConflictDto = {
              code: 'autosave_conflict_retry',
              error: 'autosave_conflict_retry',
              head_revision_index: locked.headIndex,
              lock_token: expectedToken,
            };
            throw new ConflictException(conflict);
          }

          // (d) Apply ops to the in-memory snapshot, then persist row mutations
          // + plan-meta mutations. Returns the full post-ops snapshot + meta.
          const { snapshot, meta } = await this.applyOps(tx, planId, body.ops);

          // (e) Write the new head revision (index = head+1) with the FULL
          // post-ops snapshot, then advance head + bump version atomically.
          const nextIndex = locked.headIndex + 1;
          const revision = await this.writeRevision(tx, {
            planId,
            revisionIndex: nextIndex,
            exercises: snapshot,
            planMeta: meta,
            authorId: actor.userId,
            authorKind,
            cause: body.cause,
          });
          await tx.workoutPlan.update({
            where: { id: planId },
            data: {
              head_revision_id: revision.id,
              version: { increment: 1 },
            },
          });

          // The new token is derived from the POST-commit persisted state: the
          // incremented version + the new head revision id. Deterministic, so a
          // follow-up request that echoes it passes the assert above.
          return {
            head_revision_index: nextIndex,
            lock_token: computeLockToken(planId, locked.version + 1, revision.id),
            saved_at: revision.created_at.toISOString(),
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (err) {
      throw this.coerceSerializationConflict(err);
    }
  }

  // ─── Public: undo / redo (spec §5.1) ────────────────────────────────────────

  /**
   * Undo (or redo) `planId` to the snapshot at `to_revision_index` by writing a
   * NEW head revision whose exercises = the target revision's snapshot (spec
   * §5.1). Redo is simply "undo to a later index" — there is no separate
   * endpoint. The target must be an EARLIER index than the current head (you
   * can only restore an already-recorded state, never fabricate a future one)
   * and must exist for this plan.
   */
  async applyUndo(
    planId: string,
    actor: AutosaveActor,
    rawBody: unknown,
  ): Promise<UndoResponseDto> {
    if (!isMwbAutosaveUndoEnabled()) {
      throw new NotFoundException(`Cannot POST /workout-plans/${planId}/undo`);
    }
    const body: UndoRequestInput = this.parse(UndoRequestSchema, rawBody);
    const authorKind = await this.resolveAuthorKind(actor);
    await this.authorisePlanAccess(planId, actor.userId);

    try {
      return await this.prisma.$transaction(
        async (tx) => {
          if (!isMwbAutosaveUndoEnabled()) {
            throw new NotFoundException(`Cannot POST /workout-plans/${planId}/undo`);
          }
          const locked = await this.lockPlanAndHead(tx, planId);

          // (a.0) S-MWB-3 B-328-6 head fence: an undo that names the head it
          // was requested against applies only to that head. A retry after a
          // lost response (the first attempt already moved the head) or an
          // undo racing another save is refused with the current head and a
          // fresh lock token, before any row changes, so the client reconciles
          // from server truth instead of restoring twice.
          if (
            body.expected_head_index !== undefined &&
            body.expected_head_index !== locked.headIndex
          ) {
            const conflict: UndoHeadMovedDto = {
              error: 'undo_head_moved',
              code: 'undo_head_moved',
              message:
                'This workout changed after the undo was requested. Showing the latest saved version.',
              head_revision_index: locked.headIndex,
              lock_token: computeLockToken(planId, locked.version, locked.headRevisionId),
            };
            throw new ConflictException(conflict);
          }

          // (a) The target must be strictly earlier than the current head — you
          // can only restore a state that already exists in history.
          if (body.to_revision_index >= locked.headIndex) {
            throw new BadRequestException(
              'to_revision_index must be earlier than the current head revision',
            );
          }

          // (b) Load the target revision's snapshot (must exist for this plan).
          const target = await tx.workoutPlanRevision.findUnique({
            where: {
              workout_plan_id_revision_index: {
                workout_plan_id: planId,
                revision_index: body.to_revision_index,
              },
            },
            select: { exercises_json: true, plan_meta_json: true },
          });
          if (!target) {
            throw new NotFoundException('Target revision not found for this plan');
          }
          const snapshot = this.deserialiseSnapshot(target.exercises_json);

          // (c) Replace the plan's live exercise rows with the target snapshot,
          // then write a NEW head revision (index = head+1, cause='undo') and
          // advance the head pointer + version.
          await this.replaceLiveRows(tx, planId, snapshot);
          const nextIndex = locked.headIndex + 1;
          const restored = this.restorablePlanMeta(target.plan_meta_json);
          const revision = await this.writeRevision(tx, {
            planId,
            revisionIndex: nextIndex,
            exercises: snapshot,
            // Carry the target's plan-meta snapshot forward verbatim so undo
            // restores plan metadata too, not just the exercise rows. The note
            // is always in it, also when the target is from before the note.
            planMeta: {
              ...(target.plan_meta_json as Prisma.JsonObject | null),
              day_note: restored.day_note,
            },
            authorId: actor.userId,
            authorKind,
            cause: 'undo',
          });
          // S-MWB-2: undo restores the plan's name and type too, not only the
          // snapshot JSON. A rename made through autosave (plan_meta op) lives
          // on the WorkoutPlan row, so without this an undo of a rename wrote
          // the old name into history while the builder kept showing the new
          // one. Only the builder-editable columns are restored; a snapshot
          // without them (revision 0 baselines) leaves them as is, except the
          // note: where no note was written there was none (BUILDER-NOTE-BE).
          await tx.workoutPlan.update({
            where: { id: planId },
            data: {
              head_revision_id: revision.id,
              version: { increment: 1 },
              ...restored,
            },
          });

          // Deterministic token from the POST-undo persisted state (incremented
          // version + new head revision id), matching the autosave contract so
          // a subsequent autosave can echo it through the optimistic-lock gate.
          return {
            head_revision_index: nextIndex,
            lock_token: computeLockToken(planId, locked.version + 1, revision.id),
          };
        },
        { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
      );
    } catch (err) {
      throw this.coerceSerializationConflict(err);
    }
  }

  // ─── Public: revision prune (spec §5.2 — used by the cron) ──────────────────

  /**
   * Prune `planId`'s revisions down to REVISION_RETENTION_LIMIT (operator
   * decision C: 30). Deletes the OLDEST revisions first, but NEVER:
   *   - the current head_revision_id (the live state must always be restorable),
   *   - any revision younger than REVISION_PRUNE_MIN_AGE_MS (24h safety net).
   * Returns the number of revisions actually deleted (0 when nothing to do).
   *
   * Runs in its own Serializable transaction so a concurrent autosave (which
   * appends a new head) cannot race the delete into removing a row the autosave
   * still considers head. The flag is re-checked inside the txn.
   */
  async pruneRevisionsForPlan(planId: string): Promise<number> {
    if (!isMwbAutosaveUndoEnabled()) return 0;

    const deletedCount = await this.prisma.$transaction(
      async (tx) => {
        if (!isMwbAutosaveUndoEnabled()) return 0;

        const plan = await tx.workoutPlan.findUnique({
          where: { id: planId },
          select: { head_revision_id: true },
        });
        if (!plan) return 0;

        const total = await tx.workoutPlanRevision.count({
          where: { workout_plan_id: planId },
        });
        if (total <= REVISION_RETENTION_LIMIT) return 0;

        const cutoff = new Date(Date.now() - REVISION_PRUNE_MIN_AGE_MS);
        const overflow = total - REVISION_RETENTION_LIMIT;

        // Oldest-first candidates: only revisions older than the 24h safety net,
        // never the head pointer. We take at most `overflow` of them so the
        // youngest 30 are always retained.
        const candidates = await tx.workoutPlanRevision.findMany({
          where: {
            workout_plan_id: planId,
            created_at: { lt: cutoff },
            ...(plan.head_revision_id ? { id: { not: plan.head_revision_id } } : {}),
          },
          orderBy: [{ revision_index: 'asc' }],
          take: overflow,
          select: { id: true },
        });
        if (candidates.length === 0) return 0;

        const result = await tx.workoutPlanRevision.deleteMany({
          where: { id: { in: candidates.map((c) => c.id) } },
        });
        return result.count;
      },
      { isolationLevel: Prisma.TransactionIsolationLevel.Serializable },
    );

    if (deletedCount > 0) {
      // Telemetry (spec §5.2). distinctId is the plan id (never PII); the
      // AnalyticsService wrapper is a no-op when PostHog is unconfigured and
      // never throws, so this cannot break the cron.
      this.analytics.capture(planId, Events.MWB_AUTOSAVE_REVISION_PRUNED, {
        plan_id: planId,
        deleted_count: deletedCount,
      });
    }
    return deletedCount;
  }

  /** Every non-archived plan id that currently exceeds the retention limit. */
  async findPlanIdsExceedingRetention(): Promise<string[]> {
    if (!isMwbAutosaveUndoEnabled()) return [];
    const grouped = await this.prisma.workoutPlanRevision.groupBy({
      by: ['workout_plan_id'],
      _count: { _all: true },
      having: { workout_plan_id: { _count: { gt: REVISION_RETENTION_LIMIT } } },
    });
    return grouped.map((g) => g.workout_plan_id);
  }

  // ─── Internal helpers ───────────────────────────────────────────────────────

  /**
   * Resolve the revision `author_kind` from the acting principal (matrix #11):
   *   - an AI apply path  -> 'ai'
   *   - a sub-coach (User.coach_id set) -> 'sub_coach'
   *   - a head coach / owner            -> 'coach'
   * Mirrors cloneProgramToClient's `actor.coach_id ? 'sub_coach' : 'coach'`
   * derivation so provenance is consistent across the builder.
   */
  async resolveAuthorKind(actor: AutosaveActor): Promise<AuthorKind> {
    if (actor.isAi) return 'ai';
    const user = await this.prisma.user.findUnique({
      where: { id: actor.userId },
      select: { coach_id: true },
    });
    if (!user) throw new ForbiddenException('User not found');
    return user.coach_id ? 'sub_coach' : 'coach';
  }

  /**
   * Authorise the actor against the plan's OWNER and VISIBILITY (OR-112-18,
   * S-MWB-4). The same rules the Programs library applies to its own edit
   * routes, so autosave and undo can never write where the library would
   * refuse:
   *
   *   - A day of a library master (program.is_template): only the coach who
   *     made the program edits it, and only while they are in its tenant
   *     (the head coach, or a membership-checked team sub-coach). Anyone else
   *     in the tenant who can read it (a team-shared master, or the head coach)
   *     gets 403 `program_read_only` with the duplicate path; a private master
   *     of another coach is 403 `plan_access_denied`.
   *   - A client's own copy (program.is_template = false): the tenant head
   *     coach while every client the copy belongs to is still in the tenant
   *     (else 404, owner 4), or a team sub-coach who holds every client the
   *     copy belongs to (open SubCoachAssignment; the client is `client_id`,
   *     or for older copies the clients assigned to its days). Otherwise 403
   *     `client_not_assigned`.
   *   - A standalone plan (no program): only its own coach (plan.coach_id).
   *     A team sub-coach can no longer edit the head coach's standalone plans
   *     (they could not open them either: GET /workout-plans/:id 403s).
   *
   * A foreign coach or a sub-coach of another team is 403 `plan_access_denied`.
   * A non-existent plan is a 404. Every refusal carries a stable `code` plus
   * copy that says what to do next.
   */
  private async authorisePlanAccess(planId: string, actingUserId: string): Promise<void> {
    const plan = await this.prisma.workoutPlan.findUnique({
      where: { id: planId },
      select: {
        coach_id: true,
        program_id: true,
        program: {
          select: {
            is_template: true,
            owner_user_id: true,
            visibility: true,
            client_id: true,
          },
        },
      },
    });
    if (!plan) throw new NotFoundException('Workout plan not found');
    const program = plan.program_id ? (plan.program ?? null) : null;
    const isTenantHead = plan.coach_id === actingUserId;
    // Resolved lazily: the head coach's own plans never need the lookup.
    let teamMember: boolean | null = null;
    const inTeam = async (): Promise<boolean> => {
      if (teamMember === null) {
        const headCoachId = await this.subCoachScope.getHeadCoachIdForSubCoach(actingUserId);
        teamMember = headCoachId !== null && headCoachId === plan.coach_id;
      }
      return teamMember;
    };

    // (1) A library master's day: the program's own coach only.
    if (program?.is_template) {
      const inTenant = isTenantHead || (await inTeam());
      if (inTenant && program.owner_user_id === actingUserId) return;
      if (inTenant && (isTenantHead || program.visibility === 'tenant_shared')) {
        throw new ForbiddenException({
          code: PLAN_CODE_PROGRAM_READ_ONLY,
          message: PROGRAM_READ_ONLY_MESSAGE,
        });
      }
      throw new ForbiddenException({
        code: PLAN_CODE_ACCESS_DENIED,
        message: PLAN_ACCESS_DENIED_MESSAGE,
      });
    }

    // (2) The tenant head coach edits their own plans and every client copy
    // still in the tenant; a moved client's copy is not found (owner 4).
    if (isTenantHead) {
      const where = { id: planId, ...planStaysInTenantWhere(plan.coach_id) };
      if (program && (await this.prisma.workoutPlan.count({ where })) === 0) {
        throw new NotFoundException('Workout plan not found');
      }
      return;
    }
    if (!(await inTeam())) {
      throw new ForbiddenException({
        code: PLAN_CODE_ACCESS_DENIED,
        message: PLAN_ACCESS_DENIED_MESSAGE,
      });
    }

    // (3) A team sub-coach edits a client copy only for clients they hold.
    if (program && plan.program_id) {
      const clientIds = program.client_id
        ? [program.client_id]
        : (
            await this.prisma.clientWorkoutAssignment.findMany({
              where: { workout_plan: { program_id: plan.program_id } },
              select: { client_id: true },
              distinct: ['client_id'],
            })
          ).map((a) => a.client_id);
      if (clientIds.length > 0) {
        const held = new Set(await this.subCoachScope.getAuthorizedClientIds(actingUserId));
        if (clientIds.every((id) => held.has(id))) return;
      }
      throw new ForbiddenException({
        code: PLAN_CODE_CLIENT_NOT_ASSIGNED,
        message: CLIENT_NOT_ASSIGNED_MESSAGE,
      });
    }

    // (4) A standalone plan of the head coach stays the head coach's.
    throw new ForbiddenException({
      code: PLAN_CODE_NOT_YOURS,
      message: PLAN_NOT_YOURS_MESSAGE,
    });
  }

  /**
   * Lock the plan row (SELECT … FOR UPDATE) and resolve its current head
   * revision_index. A plan with no head revision is rejected: MWB-1 guarantees
   * every program/plan is created with an initial revision (index 0), so a
   * null head means the plan predates the revision baseline and cannot be
   * autosaved/undone without an anchor (R0: never silently invent one).
   */
  private async lockPlanAndHead(
    tx: Prisma.TransactionClient,
    planId: string,
  ): Promise<{ headIndex: number; headRevisionId: string; version: number }> {
    // FOR UPDATE via raw SQL — Prisma's typed API has no row-lock modifier.
    // Parameterised (never interpolated): no injection surface. We also read
    // `version` here so the caller can derive the optimistic-lock token from
    // the row's PERSISTED concurrency markers (version + head_revision_id).
    const rows = await tx.$queryRaw<
      Array<{ head_revision_id: string | null; version: number | bigint }>
    >`
      SELECT "head_revision_id", "version" FROM "WorkoutPlan" WHERE "id" = ${planId} FOR UPDATE
    `;
    if (rows.length === 0) {
      throw new NotFoundException('Workout plan not found');
    }
    const headRevisionId = rows[0].head_revision_id;
    if (!headRevisionId) {
      throw new ConflictException('Plan has no revision baseline; cannot autosave/undo');
    }
    const head = await tx.workoutPlanRevision.findUnique({
      where: { id: headRevisionId },
      select: { revision_index: true },
    });
    if (!head) {
      // head_revision_id dangles — a data-integrity violation, never silently
      // tolerated (R0).
      throw new ConflictException('Plan head revision is missing');
    }
    // version is an Int column; coerce a possible bigint driver representation
    // to a JS number so the HMAC message string is canonical.
    return {
      headIndex: head.revision_index,
      headRevisionId,
      version: Number(rows[0].version),
    };
  }

  /**
   * Apply the ops to the plan's live (non-archived) exercise rows and the
   * plan-meta, persisting each mutation, and return the FULL post-ops snapshot
   * (ordered) plus the resolved plan-meta snapshot for the revision row.
   *
   * Strategy: load the current live rows keyed by id, fold the ops over an
   * in-memory model, then persist by soft-archiving the prior live rows and
   * re-creating the resulting set. This mirrors the legacy setExercises
   * soft-archive contract so assigned-client snapshots are never disturbed,
   * and lets a single batch mix upserts / removes / reorders coherently.
   */
  private async applyOps(
    tx: Prisma.TransactionClient,
    planId: string,
    ops: AutosaveOpInput[],
  ): Promise<{ snapshot: RevisionExerciseRow[]; meta: Prisma.JsonValue }> {
    const liveRows = await tx.workoutPlanExercise.findMany({
      where: { workout_plan_id: planId, archived_at: null },
      orderBy: { order: 'asc' },
    });

    // In-memory model keyed by row id, preserving insertion order.
    const model = new Map<string, RevisionExerciseRow & { _key: string }>();
    let synthCounter = 0;
    const synthKey = () => `__new_${synthCounter++}`;
    for (const [at, r] of liveRows.entries()) {
      model.set(r.id, {
        _key: r.id,
        exercise_external_id: r.exercise_external_id,
        order: at + 1, // its place: the stored numbers may have gaps
        sets: r.sets,
        reps_or_duration_seconds: r.reps_or_duration_seconds,
        weight_lbs: r.weight_lbs ?? null,
        rest_seconds: r.rest_seconds ?? null,
        superset_group_id: r.superset_group_id ?? null,
        notes: r.notes ?? null,
        alternative_external_ids: alternativesOf(r),
        unit: unitOf(r),
      });
    }

    let metaPatch: Record<string, unknown> = {};

    for (const op of ops) {
      switch (op.op) {
        case 'upsert_exercise': {
          const row = this.fromRowInput(op.payload);
          if (op.row_id) {
            if (!model.has(op.row_id)) {
              throw new BadRequestException(
                `upsert_exercise row_id ${op.row_id} is not a live row`,
              );
            }
            // C1V2-C1: an autosaved row keeps the coach's swaps (only Save sets them),
            // and its unit unless the phone sent one (TIMED-SETS-BE).
            model.set(op.row_id, { ...model.get(op.row_id), _key: op.row_id, ...row });
          } else {
            const key = synthKey();
            model.set(key, { _key: key, ...row });
          }
          break;
        }
        case 'remove_exercise': {
          if (!model.delete(op.row_id)) {
            throw new BadRequestException(`remove_exercise row_id ${op.row_id} is not a live row`);
          }
          break;
        }
        case 'reorder': {
          // Re-key the model into the requested order. Every id must be live
          // and the set must match exactly (no missing / extra ids) so a
          // reorder can never silently drop or duplicate a row.
          const keys = [...model.keys()];
          const requested = op.row_ids;
          if (
            requested.length !== keys.length ||
            !requested.every((id) => model.has(id)) ||
            new Set(requested).size !== requested.length
          ) {
            throw new BadRequestException(
              'reorder row_ids must be a permutation of the live row ids',
            );
          }
          const reordered = new Map<string, RevisionExerciseRow & { _key: string }>();
          requested.forEach((id, idx) => {
            const existing = model.get(id)!;
            reordered.set(id, { ...existing, order: idx + 1 });
          });
          model.clear();
          for (const [k, v] of reordered) model.set(k, v);
          break;
        }
        case 'plan_meta': {
          metaPatch = { ...metaPatch, ...op.meta };
          break;
        }
      }
    }

    // The order is the place each row names (an op's own, else the one it has; equal ones as they came), so a new row
    // stands where the coach put it. What is stored counts 1, 2, 3 without a gap.
    const inOrder = [...model.values()].reverse().sort((a, b) => a.order - b.order);
    const finalRows: RevisionExerciseRow[] = inOrder.map((r, idx) => ({
      exercise_external_id: r.exercise_external_id,
      order: idx + 1,
      sets: r.sets,
      reps_or_duration_seconds: r.reps_or_duration_seconds,
      weight_lbs: r.weight_lbs,
      rest_seconds: r.rest_seconds,
      superset_group_id: r.superset_group_id,
      notes: r.notes,
      alternative_external_ids: alternativesOf(r),
      unit: unitOf(r),
    }));

    // Persist: soft-archive the prior live rows, then re-create the result set.
    await this.replaceLiveRows(tx, planId, finalRows);

    // Resolve the plan-meta snapshot. plan_meta ops patch name/type/duration/
    // week/day; we apply the patch to the plan row (only the columns that exist
    // on WorkoutPlan) and fold the rest into the JSON snapshot.
    const meta = await this.applyPlanMeta(tx, planId, metaPatch);
    return { snapshot: finalRows, meta };
  }

  /**
   * Replace `planId`'s live exercise rows with `rows`: soft-archive the current
   * live set (archived_at = now, mirroring setExercises) then createMany the new
   * set. Used by both the autosave op-apply path and the undo restore path so
   * the two share one persistence contract.
   */
  private async replaceLiveRows(
    tx: Prisma.TransactionClient,
    planId: string,
    rows: RevisionExerciseRow[],
  ): Promise<void> {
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
          weight_lbs: r.weight_lbs,
          rest_seconds: r.rest_seconds,
          superset_group_id: r.superset_group_id,
          notes: r.notes,
          alternative_external_ids: alternativesOf(r),
          unit: unitOf(r),
        })),
      });
    }
  }

  /**
   * The columns an undo puts back from a revision's plan-meta snapshot (the
   * fields the builder edits through `plan_meta`). A snapshot without the
   * minutes leaves them, one that says null clears them; one without a note is
   * from a time without a note.
   */
  private restorablePlanMeta(meta: Prisma.JsonValue | null): RestoredPlanMeta {
    const out: RestoredPlanMeta = { day_note: null };
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return out;
    if (typeof meta.day_note === 'string') out.day_note = meta.day_note;
    const minutes = meta.duration_estimate_minutes;
    if (typeof minutes === 'number' || minutes === null) out.duration_estimate_minutes = minutes;
    const name = meta.name;
    if (typeof name === 'string' && name.trim().length > 0) out.name = name;
    const type = meta.type;
    if (type === 'strength' || type === 'cardio' || type === 'mobility') out.type = type;
    return out;
  }

  /**
   * Apply the plan_meta patch to the WorkoutPlan row (only the columns that
   * physically exist: name, type, duration_estimate_minutes, day_note,
   * week_index, day_index) and return the full plan-meta JSON snapshot for the
   * revision row.
   * `duration_weeks` from the op is a program-level concept with no plan column;
   * it is preserved in the JSON snapshot only (never silently dropped).
   */
  private async applyPlanMeta(
    tx: Prisma.TransactionClient,
    planId: string,
    patch: Record<string, unknown>,
  ): Promise<Prisma.JsonValue> {
    const data: Prisma.WorkoutPlanUpdateInput = {};
    if (typeof patch.name === 'string') data.name = patch.name;
    if (typeof patch.type === 'string') {
      data.type = patch.type as Prisma.WorkoutPlanUpdateInput['type'];
    }
    if (typeof patch.duration_weeks === 'number') {
      // duration_weeks has no plan column; only mapped into the JSON snapshot.
    }
    if (typeof patch.week_index === 'number') data.week_index = patch.week_index;
    if (typeof patch.day_index === 'number') data.day_index = patch.day_index;
    const { day_note, duration_estimate_minutes: minutes } = patch;
    if (typeof day_note === 'string' || day_note === null) data.day_note = day_note;
    if (typeof minutes === 'number' || minutes === null) data.duration_estimate_minutes = minutes;

    const plan =
      Object.keys(data).length > 0
        ? await tx.workoutPlan.update({ where: { id: planId }, data })
        : await tx.workoutPlan.findUniqueOrThrow({ where: { id: planId } });

    const snapshot: Record<string, unknown> = planMetaJson(plan);
    if (typeof patch.duration_weeks === 'number') {
      snapshot.duration_weeks = patch.duration_weeks;
    }
    return snapshot as Prisma.JsonValue;
  }

  /**
   * Write one WorkoutPlanRevision row inside the caller's transaction.
   *
   * NOTE (BUILDER_BRIEF file-surface §, shared-helper decision): the brief
   * permits extracting the literal `tx.workoutPlanRevision.create` block at
   * workout-builder.service.ts:984-1004 into a shared `writePlanRevision`
   * ONLY if the extraction touches <=10 lines of that function. It does not —
   * the existing block also computes plan_meta_json inline AND performs a
   * follow-up `workoutPlan.update({ head_revision_id })`, so a faithful
   * extraction would restructure ~20 lines of cloneProgramToClient/copyProgramPlans.
   * Per the brief that forbids the extraction, so this is the DUPLICATED literal
   * create call (the brief's explicit fallback), kept byte-faithful to the
   * MWB-1 shape (same columns, same InputJsonValue cast).
   */
  private async writeRevision(
    tx: Prisma.TransactionClient,
    args: {
      planId: string;
      revisionIndex: number;
      exercises: RevisionExerciseRow[];
      planMeta: Prisma.JsonValue;
      authorId: string;
      authorKind: AuthorKind;
      cause: AutosaveCause | 'undo';
    },
  ): Promise<{ id: string; created_at: Date }> {
    return tx.workoutPlanRevision.create({
      data: {
        workout_plan_id: args.planId,
        revision_index: args.revisionIndex,
        exercises_json: args.exercises as unknown as Prisma.InputJsonValue,
        plan_meta_json: (args.planMeta ?? {}) as Prisma.InputJsonValue,
        author_id: args.authorId,
        author_kind: args.authorKind,
        cause: args.cause,
      },
      select: { id: true, created_at: true },
    });
  }

  /** Map a validated row input onto the internal snapshot row shape. */
  private fromRowInput(input: UpsertExerciseRowInput): RevisionExerciseRow {
    return {
      exercise_external_id: input.exercise_external_id,
      order: input.order,
      sets: input.sets,
      reps_or_duration_seconds: input.reps_or_duration_seconds,
      weight_lbs: input.weight_lbs ?? null,
      rest_seconds: input.rest_seconds ?? null,
      superset_group_id: input.superset_group_id ?? null,
      notes: input.notes ?? null,
      // TIMED-SETS-BE: only when sent, so an edit without one keeps the row's unit.
      ...(input.unit ? { unit: input.unit } : {}),
    };
  }

  /**
   * Deserialise a stored exercises_json snapshot back into ordered rows. The
   * snapshot is always an array of RevisionExerciseRow (written by writeRevision
   * or the MWB-1 baseline serialiseExerciseRows). A non-array payload is a
   * data-integrity violation, surfaced loudly (R0) rather than silently treated
   * as empty.
   */
  private deserialiseSnapshot(json: Prisma.JsonValue): RevisionExerciseRow[] {
    if (!Array.isArray(json)) {
      throw new ConflictException('Revision snapshot is malformed (not an array)');
    }
    return (json as unknown as RevisionExerciseRow[])
      .slice()
      .sort((a, b) => a.order - b.order)
      .map((r, idx) => ({
        exercise_external_id: r.exercise_external_id,
        order: idx + 1,
        sets: r.sets,
        reps_or_duration_seconds: r.reps_or_duration_seconds,
        weight_lbs: r.weight_lbs ?? null,
        rest_seconds: r.rest_seconds ?? null,
        superset_group_id: r.superset_group_id ?? null,
        notes: r.notes ?? null,
        alternative_external_ids: alternativesOf(r),
        unit: unitOf(r),
      }));
  }

  /** Reject an ops batch whose serialized size exceeds the 64 KB cap (§6.2). */
  private assertOpsByteBudget(ops: AutosaveOpInput[]): void {
    const bytes = Buffer.byteLength(JSON.stringify(ops), 'utf8');
    if (bytes > AUTOSAVE_OPS_MAX_BYTES) {
      throw new BadRequestException(`ops payload exceeds the ${AUTOSAVE_OPS_MAX_BYTES}-byte limit`);
    }
  }

  /**
   * Coerce a Postgres serialization/deadlock failure raised under Serializable
   * isolation into a typed ConflictException('autosave_conflict_retry') — never
   * a leaked Prisma error (raw HTTP 500). Any other error is rethrown unchanged.
   * Mirrors cloneProgramToClient's P2034 posture (MWB-2 R3).
   *
   * Two Prisma surfaces can carry the same underlying conflict and BOTH must be
   * coerced:
   *   - P2034 — Prisma's own "transaction conflict / write conflict" code,
   *     raised when a serialization failure occurs inside a TYPED query Prisma
   *     manages directly.
   *   - P2010 — "raw query failed", raised when the failure occurs inside a
   *     `$queryRaw`/`$executeRaw`. The optimistic lock here is a raw
   *     `SELECT … FOR UPDATE`, so under Serializable a concurrent committed
   *     update surfaces as P2010 whose message carries the Postgres SQLSTATE
   *     `40001` (serialization_failure) — and, defensively, `40P01`
   *     (deadlock_detected), the same optimistic-conflict class. Without this
   *     branch the loser of a real race leaks a raw 500 instead of a typed 409
   *     (proven by the live concurrency spec, matrix #1/#8).
   */
  private coerceSerializationConflict(err: unknown): unknown {
    if (err instanceof Prisma.PrismaClientKnownRequestError) {
      if (err.code === 'P2034') {
        return new ConflictException('autosave_conflict_retry');
      }
      if (err.code === 'P2010' && this.isPgSerializationFailure(err.message)) {
        return new ConflictException('autosave_conflict_retry');
      }
    }
    return err;
  }

  /**
   * True when a raw-query error message carries a Postgres serialization-class
   * SQLSTATE: `40001` (serialization_failure) or `40P01` (deadlock_detected).
   * Both are transient optimistic-concurrency conflicts the client should
   * retry, not server faults.
   */
  private isPgSerializationFailure(message: string): boolean {
    return /\b(40001|40P01)\b/.test(message);
  }

  /** Validate `raw` against a zod schema or throw a uniform 400 envelope. */
  private parse<T>(
    schema: {
      safeParse: (v: unknown) => {
        success: boolean;
        data?: T;
        error?: { issues: unknown[] };
      };
    },
    raw: unknown,
  ): T {
    const result = schema.safeParse(raw);
    if (!result.success) {
      throw new BadRequestException({
        error: 'INVALID_BODY',
        issues: result.error?.issues ?? [],
      });
    }
    return result.data as T;
  }
}
