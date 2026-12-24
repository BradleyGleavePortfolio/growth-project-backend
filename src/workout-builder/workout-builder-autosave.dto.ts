/**
 * MWB-3 — zod schemas for the autosave + real-undo endpoints (spec §6.2 / §5.1).
 *
 * Body validation is intentionally zod, NOT class-validator — the same
 * rationale as coach-media.dto.ts / package-contents.dto.ts: the global
 * class-validator ValidationPipe (forbidNonWhitelisted) would silently strip
 * unknown payload keys before the controller saw them, which on a diff-op
 * payload would mean an unrecognised `op` field vanishes and the autosave
 * "succeeds" with the op dropped (a silent failure — forbidden by R0). With
 * `.strict()` zod schemas an unknown key is a hard 400 instead.
 *
 * The controller binds `@Body() body: unknown` and the service runs the schema
 * via `safeParse`, throwing `BadRequestException({ error: 'INVALID_BODY', ... })`
 * — identical to the coach-media surface so the API error envelope is uniform.
 */

import { z } from 'zod';
import { PLAN_EXERCISE_UNITS } from './plan-exercise-fields';

// ─── Bounds (spec §6.2; mirror UpsertExerciseRowDto class-validator bounds) ───

/** Max diff ops in a single autosave batch (spec §6.2: 1..200). */
export const AUTOSAVE_OPS_MIN = 1;
export const AUTOSAVE_OPS_MAX = 200;

/** Max serialized size of the `ops` array (spec §6.2: 64 KB). */
export const AUTOSAVE_OPS_MAX_BYTES = 64 * 1024;

/** Server-issued optimistic-concurrency lock token: exactly 16 lowercase hex chars. */
export const LOCK_TOKEN_RE = /^[0-9a-f]{16}$/;

/** Exercise-row notes ceiling — mirrors UpsertExerciseRowDto.notes (@MaxLength(500)). */
const NOTES_MAX_LEN = 500;
/** Plan name ceiling — mirrors UpdateWorkoutPlanDto.name (@MaxLength(120)). */
const PLAN_NAME_MAX_LEN = 120;
/**
 * BUILDER-NOTE-BE: counted as the phone's own counter does, by the length of the string (an emoji is two or more). zod's
 * max() counts an emoji as one, so the note has its own check, with max()'s own refusal.
 */
const DAY_NOTE_MAX_LEN = 280;
/** The most minutes CreateWorkoutPlanDto and UpdateWorkoutPlanDto take for the same column. */
const PLAN_MINUTES_MAX = 600;
/** sets ceiling — mirrors UpsertExerciseRowDto.sets (@Max(100)). */
const SETS_MAX = 100;

// ─── Exercise-row payload (mirror UpsertExerciseRowDto bounds, spec §6.2) ─────

/**
 * Mirror of UpsertExerciseRowDto's validated bounds, expressed in zod. Kept
 * field-for-field identical so the autosave diff path can never persist a row
 * the legacy PUT /exercises path would have rejected (R0: one validation truth).
 */
export const UpsertExerciseRowSchema = z
  .object({
    exercise_external_id: z.string().min(1),
    order: z.number().int().min(1),
    sets: z.number().int().min(1).max(SETS_MAX),
    reps_or_duration_seconds: z.number().int().min(1),
    weight_lbs: z.number().min(0).nullable().optional(),
    rest_seconds: z.number().int().min(0).nullable().optional(),
    superset_group_id: z.string().min(1).nullable().optional(),
    notes: z.string().max(NOTES_MAX_LEN).nullable().optional(),
    // TIMED-SETS-BE: reps or seconds. Absent = reps on a new row; an edit keeps the row's unit.
    unit: z.enum(PLAN_EXERCISE_UNITS).optional(),
  })
  .strict();

// ─── Diff ops (spec §6.2: discriminated union on `op`) ────────────────────────

/** `{ op: 'upsert_exercise', row_id?, payload }` — create/replace one row. */
export const UpsertExerciseOpSchema = z
  .object({
    op: z.literal('upsert_exercise'),
    // row_id optional: present => update that row, absent => insert a new one.
    row_id: z.guid().optional(),
    payload: UpsertExerciseRowSchema,
  })
  .strict();

/** `{ op: 'remove_exercise', row_id }` — soft-archive one row. */
export const RemoveExerciseOpSchema = z
  .object({
    op: z.literal('remove_exercise'),
    row_id: z.guid(),
  })
  .strict();

/** `{ op: 'reorder', row_ids }` — set the display order of the live rows. */
export const ReorderOpSchema = z
  .object({
    op: z.literal('reorder'),
    // 0..200 ids; an empty array is a no-op reorder (still valid).
    row_ids: z.array(z.guid()).max(AUTOSAVE_OPS_MAX),
  })
  .strict();

/** `{ op: 'plan_meta', meta }` — patch plan-level metadata. */
export const PlanMetaOpSchema = z
  .object({
    op: z.literal('plan_meta'),
    meta: z
      .object({
        name: z.string().min(1).max(PLAN_NAME_MAX_LEN).optional(),
        type: z.enum(['strength', 'cardio', 'mobility']).optional(),
        duration_weeks: z.number().int().min(1).max(520).optional(),
        week_index: z.number().int().min(0).optional(),
        day_index: z.number().int().min(0).optional(),
        // One note for everybody who gets the workout; null or only spaces: none.
        day_note: z
          .string()
          .trim()
          .superRefine((input, ctx) => {
            if (input.length <= DAY_NOTE_MAX_LEN) return;
            const over = { origin: 'string', maximum: DAY_NOTE_MAX_LEN, inclusive: true } as const;
            ctx.addIssue({ code: 'too_big', ...over, input });
          })
          .transform((note) => note || null)
          .nullable()
          .optional(),
        duration_estimate_minutes: z
          .number()
          .int()
          .min(1)
          .max(PLAN_MINUTES_MAX)
          .nullable()
          .optional(),
      })
      .strict()
      .refine((v) => Object.keys(v).length > 0, {
        message: 'plan_meta.meta must set at least one field',
      }),
  })
  .strict();

/** One autosave diff op — discriminated on the `op` literal (spec §6.2). */
export const AutosaveOpSchema = z.discriminatedUnion('op', [
  UpsertExerciseOpSchema,
  RemoveExerciseOpSchema,
  ReorderOpSchema,
  PlanMetaOpSchema,
]);

// ─── Autosave batch (request body of PATCH …/autosave, spec §6.2) ─────────────

/** `cause` provenance for the revision a batch produces (spec §6.2). */
export const AutosaveCauseSchema = z.enum(['manual_edit', 'autosave', 'ai_apply']);

/**
 * Request body for `PATCH /workout-plans/:planId/autosave`. The `ops` array is
 * additionally byte-bounded in the service (the 64 KB serialized cap, spec
 * §6.2) because zod's `.max()` only counts elements, not serialized size.
 */
export const AutosaveBatchSchema = z
  .object({
    base_revision_index: z.number().int().min(0),
    lock_token: z.string().regex(LOCK_TOKEN_RE, {
      message: 'lock_token must be 16 lowercase hex chars',
    }),
    ops: z.array(AutosaveOpSchema).min(AUTOSAVE_OPS_MIN).max(AUTOSAVE_OPS_MAX),
    cause: AutosaveCauseSchema,
  })
  .strict();

// ─── Undo request (request body of POST …/undo, spec §5.1) ────────────────────

/**
 * Request body for `POST /workout-plans/:planId/undo`. Redo is "undo to a later
 * revision index" — no separate field (spec §5.1).
 */
export const UndoRequestSchema = z
  .object({
    to_revision_index: z.number().int().min(0),
    /**
     * S-MWB-3 (B-328-6): optional head fence. When sent, the undo applies only
     * if the plan's head is still this index; otherwise a typed 409
     * `undo_head_moved` carries the current head so the client reconciles. A
     * retried undo whose first attempt already committed (response lost) is
     * therefore refused instead of restoring a second time.
     */
    expected_head_index: z.number().int().min(0).optional(),
  })
  .strict();

// ─── Inferred input types ─────────────────────────────────────────────────────

export type UpsertExerciseRowInput = z.infer<typeof UpsertExerciseRowSchema>;
export type AutosaveOpInput = z.infer<typeof AutosaveOpSchema>;
export type AutosaveCause = z.infer<typeof AutosaveCauseSchema>;
export type AutosaveBatchInput = z.infer<typeof AutosaveBatchSchema>;
export type UndoRequestInput = z.infer<typeof UndoRequestSchema>;

// ─── Response shapes (R68: explicit, no `unknown`/`any` across the boundary) ──

/** 200 response of a successful autosave (spec §6.2). */
export interface AutosaveResponseDto {
  head_revision_index: number;
  lock_token: string;
  /** ISO-8601 timestamp the head revision was committed. */
  saved_at: string;
}

/** 200 response of a successful undo/redo (spec §5.1). */
export interface UndoResponseDto {
  head_revision_index: number;
  lock_token: string;
}

/**
 * B-MWB409 — the three 409 codes whose body carries the current head index and
 * a fresh lock token. HttpExceptionFilter passes exactly these two fields to the
 * client for exactly these codes (src/filters/error-details.ts), keyed on the
 * exception's `code`, so every one of these bodies sets `code` (= `error`).
 */
export type MwbHeadConflictCode =
  | 'autosave_lock_stale'
  | 'autosave_conflict_retry'
  | 'undo_head_moved';

/** 409 body of a head conflict: the client adopts the head and token, then retries. */
export interface MwbHeadConflictDto {
  code: MwbHeadConflictCode;
  error: MwbHeadConflictCode;
  message?: string;
  head_revision_index: number;
  lock_token: string;
}

/**
 * 409 conflict body for an autosave optimistic-concurrency failure (spec §6.2).
 * Two discriminated causes share this shape:
 *   - `autosave_lock_stale`     — the client's `lock_token` does not match the
 *     deterministic token derived from the plan's persisted (version,
 *     head_revision_id) state (a stale optimistic lock).
 *   - `autosave_conflict_retry` — a stale `base_revision_index`.
 * Both carry the current head index + a freshly-derived lock_token so the client
 * can rebase and retry. The lock_token wire shape is unchanged (16 hex chars).
 * A Postgres serialization conflict is a plain 409 `autosave_conflict_retry`
 * message with neither field (there is no committed head to report).
 */
export interface AutosaveConflictDto extends MwbHeadConflictDto {
  code: 'autosave_conflict_retry' | 'autosave_lock_stale';
  error: 'autosave_conflict_retry' | 'autosave_lock_stale';
}

/** 409 body of a fenced undo whose `expected_head_index` is no longer the head. */
export interface UndoHeadMovedDto extends MwbHeadConflictDto {
  code: 'undo_head_moved';
  error: 'undo_head_moved';
  message: string;
}
