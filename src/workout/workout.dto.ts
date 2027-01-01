import {
  Allow,
  IsString,
  IsOptional,
  IsNumber,
  IsInt,
  IsPositive,
  IsRFC3339,
  IsIn,
  IsArray,
  ValidateNested,
  IsDateString,
  IsNotEmpty,
  IsUUID,
  ValidateIf,
  MaxLength,
  ArrayMaxSize,
  Min,
  Max,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';

// SECURITY: allow-list DTOs for workout writes. Previous impl accepted
// `@Body() body: any` and spread into Prisma — which (for routines) let a
// client set `creator_id` to another user, claiming ownership of arbitrary
// routines. See audit C4/H10.

const MUSCLE_GROUPS = ['chest', 'back', 'legs', 'shoulders', 'arms', 'core', 'cardio', 'full_body'] as const;
type MuscleGroup = (typeof MUSCLE_GROUPS)[number];
const INTENSITIES = ['light', 'moderate', 'hard', 'max'] as const;
type Intensity = (typeof INTENSITIES)[number];

// Resumed sessions and queued uploads can include more than a day's elapsed time.
// Cap valid integers without converting values that should fail validation.
const capWorkoutDuration = ({ value }: { value: unknown }) =>
  typeof value === 'number' && Number.isInteger(value) ? Math.min(value, 1440) : value;

export class CreateExerciseSetDto {
  @IsString()
  @MaxLength(200)
  exercise_name!: string;

  @IsIn(MUSCLE_GROUPS)
  muscle_group!: MuscleGroup;

  @IsInt()
  @Min(0)
  @Max(100)
  sets_completed!: number;

  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  reps_per_set!: number[];

  @IsArray()
  @ArrayMaxSize(100)
  @IsNumber({}, { each: true })
  weight_per_set!: number[];

  /** FREE-WORKOUT: the seconds each set was held (a plank of 45, then one of 30), in the order of its sets; 0: not timed. */
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @IsInt({ each: true })
  @Min(0, { each: true })
  @Max(86_400, { each: true })
  seconds_per_set?: number[] | null;

  /** FREE-WORKOUT: how long a run, walk, ride, row or swim took (up to a week), and how far it went. Either is enough. */
  @IsOptional()
  @IsInt()
  @Min(1)
  @Max(604_800)
  duration_seconds?: number | null;

  @IsOptional()
  @IsNumber()
  @IsPositive()
  @Max(2_000_000)
  distance_meters?: number | null;

  @IsOptional()
  @IsNumber()
  @Min(0)
  @Max(10)
  rpe?: number;

  @IsOptional()
  @IsString()
  @MaxLength(1000)
  notes?: string;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  video_url?: string;

  /** TRAIN-BE2: the catalog id the set was logged under (an /exercises id or a seed: id), for exact history. */
  @IsOptional()
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  exercise_external_id?: string;

  /**
   * SET-ASKED-BE: the plan row the set was logged from: her assignment's id and the row's order.
   * The server copies what that row asked; a reference it cannot use (malformed, another member's,
   * no row at that order) is ignored, never a 400, so the log is always saved.
   */
  @Allow()
  plan_assignment_id?: unknown;

  @Allow()
  plan_order?: unknown;
}

const trim = ({ value }: { value: unknown }) => (typeof value === 'string' ? value.trim() : value);

/**
 * TRAIN-BE2: GET /workouts/exercise-history. The catalog id, the name, or both (sets logged
 * without an id match by name).
 */
export class ExerciseHistoryQueryDto {
  @ValidateIf((q: ExerciseHistoryQueryDto) => q.name === undefined || q.exercise_id !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  exercise_id?: string;

  @ValidateIf((q: ExerciseHistoryQueryDto) => q.exercise_id === undefined || q.name !== undefined)
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(200)
  name?: string;
}

/** TRAIN-BE2: PUT /coach/clients/:id/workouts/:workoutId/comment. */
export class WorkoutCommentDto {
  @Transform(trim)
  @IsString()
  @IsNotEmpty()
  @MaxLength(1000)
  body!: string;
}

export class CreateWorkoutDto {
  @IsOptional()
  @IsDateString()
  date?: string;

  /**
   * FREE-WORKOUT: when it began, with its offset from UTC. An instant that is later than now or not of the day it is
   * saved under is left out, never a 400: the workout is saved with its day.
   */
  @IsOptional()
  @IsRFC3339()
  started_at?: string | null;

  @IsString()
  @MaxLength(200)
  workout_name!: string;

  @IsString()
  @MaxLength(100)
  workout_type!: string;

  @IsOptional()
  @Transform(capWorkoutDuration, { toClassOnly: true })
  @IsInt()
  @Min(0)
  @Max(1440)
  duration_minutes?: number;

  @IsOptional()
  @IsIn(INTENSITIES)
  intensity?: Intensity;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CreateExerciseSetDto)
  exercises?: CreateExerciseSetDto[];
}

export class CreateRoutineExerciseDto {
  @IsString()
  @MaxLength(200)
  exercise_name!: string;

  @IsIn(MUSCLE_GROUPS)
  muscle_group!: MuscleGroup;

  @IsInt()
  @Min(0)
  @Max(100)
  default_sets!: number;

  @IsInt()
  @Min(0)
  @Max(1000)
  default_reps!: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(3600)
  default_rest_seconds?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  video_url?: string;

  @IsInt()
  @Min(0)
  order_index!: number;

  // EXID-BE (#189-D4 op 1): the library exercise (ExerciseCatalogItem id) this row came from, so Watch
  // video opens its video. Omit or send null for an exercise of the client's own. An id with no library
  // row is saved as null and the rest of the routine still saves (WorkoutService).
  @IsOptional()
  @IsUUID()
  catalog_exercise_id?: string | null;
}

export class CreateRoutineDto {
  @IsString()
  @MaxLength(200)
  name!: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  // `is_template` is intentionally NOT writable here — only admins should be
  // able to flip this bit, since is_template=true makes the routine visible to
  // every user via the `{ OR: [...] }` clause in getRoutines. Exposing it here
  // would let a client publish arbitrary routines to the whole platform.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CreateRoutineExerciseDto)
  exercises?: CreateRoutineExerciseDto[];
}

export class UpdateRoutineDto {
  @IsOptional()
  @IsString()
  @MaxLength(200)
  name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  description?: string;

  // UX-WORKOUT-124: the client routine editor sends the full exercise list.
  // Replace-all, same bounds as CreateRoutineDto. Without this field the
  // strict ValidationPipe rejected every routine edit with a 400.
  @IsOptional()
  @IsArray()
  @ArrayMaxSize(50)
  @ValidateNested({ each: true })
  @Type(() => CreateRoutineExerciseDto)
  exercises?: CreateRoutineExerciseDto[];
}

// Patch DTO for an already-logged WorkoutSession. Mirrors the create-side
// allow-list — every field is optional, but if present each is bounded the
// same way as CreateWorkoutDto. `exercises` is intentionally replace-all so
// the mobile client can send the corrected canonical list without having to
// reason about per-row id reconciliation. See QA P0-W1.
export class UpdateWorkoutDto {
  @IsOptional()
  @IsDateString()
  date?: string;

  /**
   * FREE-WORKOUT: when it began, with its offset from UTC. An instant that is later than now or not of the day it is
   * saved under is left out, never a 400: the workout is saved with its day.
   */
  @IsOptional()
  @IsRFC3339()
  started_at?: string | null;

  @IsOptional()
  @IsString()
  @MaxLength(200)
  workout_name?: string;

  @IsOptional()
  @IsString()
  @MaxLength(100)
  workout_type?: string;

  @IsOptional()
  @Transform(capWorkoutDuration, { toClassOnly: true })
  @IsInt()
  @Min(0)
  @Max(1440)
  duration_minutes?: number;

  @IsOptional()
  @IsIn(INTENSITIES)
  intensity?: Intensity;

  @IsOptional()
  @IsString()
  @MaxLength(2000)
  notes?: string;

  @IsOptional()
  @IsArray()
  @ArrayMaxSize(100)
  @ValidateNested({ each: true })
  @Type(() => CreateExerciseSetDto)
  exercises?: CreateExerciseSetDto[];
}
