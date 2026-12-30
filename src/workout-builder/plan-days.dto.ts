import { applyDecorators } from '@nestjs/common';
import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsISO8601,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
  Matches,
  Max,
  MaxLength,
  Min,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { PLAN_EXERCISE_UNITS, type PlanExerciseUnitValue } from './plan-exercise-fields';
import { COACH_TEXT_MAX } from './workout-builder.dto';

/** The largest count a logged set can keep (ExerciseSet.asked_count). */
const COUNT_MAX = 2_147_483_647;
/** A field of an exercise: may be left out on one that stands (null is not left out), never on an added one. */
const NeededWhenAdded = () =>
  ValidateIf((row: PlanDayRowDto, value) => value !== undefined || row.from === undefined);
/** Without the spaces around it; a blank text is none. */
const Trimmed = () =>
  Transform(({ value }) => (typeof value === 'string' ? value.trim() || null : value));

/** A real calendar day, YYYY-MM-DD. */
export const IsDay = () =>
  applyDecorators(Matches(/^20\d\d-\d\d-\d\d$/), IsISO8601({ strict: true }));
/** Checked unless left out; null is not left out. */
const UnlessLeftOut = () => ValidateIf((_body, value) => value !== undefined);
/** The coach's list of exercises for one day. */
const IsExerciseList = () =>
  applyDecorators(
    IsArray(),
    ArrayMinSize(1),
    ArrayMaxSize(200),
    ArrayUnique((row: PlanDayRowDto) => row.from ?? row),
    IsObject({ each: true }),
    ValidateNested({ each: true }),
    Type(() => PlanDayRowDto),
  );
/** The note of one day; null and a blank one are none. */
const IsDayNote = () =>
  applyDecorators(IsOptional(), Trimmed(), IsString(), MaxLength(COACH_TEXT_MAX));
/** Other days of the client, by their ids. */
const IsOtherDays = () =>
  applyDecorators(
    UnlessLeftOut(),
    IsArray(),
    ArrayMaxSize(200),
    ArrayUnique(),
    IsUUID('all', { each: true }),
  );

/** One exercise of the new list; the limits of UpsertExerciseRowDto. In the last three null is none. */
export class PlanDayRowDto {
  /** The number that was read; without it the exercise is an added one. */
  @ValidateIf((_row, value) => value !== undefined)
  @IsInt()
  from?: number;

  @NeededWhenAdded()
  @IsString()
  @IsNotEmpty()
  exercise_external_id?: string;

  @NeededWhenAdded()
  @IsInt()
  @Min(1)
  @Max(100)
  sets?: number;

  @NeededWhenAdded()
  @IsInt()
  @Min(1)
  @Max(COUNT_MAX)
  reps_or_duration_seconds?: number;

  @NeededWhenAdded()
  @IsIn(PLAN_EXERCISE_UNITS)
  unit?: PlanExerciseUnitValue;

  /** Pounds, with every digit it comes with; 0 is body weight. */
  @IsOptional()
  @IsNumber()
  @Min(0)
  weight_lbs?: number | null;

  @IsOptional()
  @IsInt()
  @Min(0)
  @Max(COUNT_MAX)
  rest_seconds?: number | null;

  @IsOptional()
  @Trimmed()
  @IsString()
  @MaxLength(COACH_TEXT_MAX)
  notes?: string | null;
}

/** PUT /coach/clients/:clientId/plan-days/:id: the exercises in their new order, the day's note, or both. */
export class SavePlanDayDto {
  /** `version` of the day as it was read. */
  @IsString()
  @IsNotEmpty()
  version!: string;

  @ValidateIf((day: SavePlanDayDto, value) => value !== undefined || day.note === undefined)
  @IsExerciseList()
  exercises?: PlanDayRowDto[];

  @IsDayNote()
  note?: string | null;

  /** The other days the change goes on to, by their ids: the ones the coach was shown, never the day of the path. */
  @IsOtherDays()
  also?: string[];
}

/** POST /coach/clients/:clientId/plan-days/undo: a change by its `change_id`, and the days it was sent to. */
export class UndoPlanDaysDto {
  @IsUUID('all')
  change_id!: string;

  @ArrayMinSize(1)
  @ArrayMaxSize(201)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  ids!: string[];
}

/** POST /coach/clients/:clientId/plan-days/move: one day to another date, and others by as many days. */
export class MovePlanDayDto {
  @IsUUID('all')
  id!: string;

  /** The date the coach saw it on: the others go by the days between the two. */
  @IsDay()
  from!: string;

  @IsDay()
  to!: string;

  @IsOtherDays()
  also?: string[];
}

/** POST /coach/clients/:clientId/plan-days: one of the coach's saved workouts as one more day, with its changes. */
export class AddPlanDayDto {
  @IsUUID('all')
  workout_plan_id!: string;

  @IsDay()
  day!: string;

  /** `head_revision_id` of the workout as it was read, null when it had none; a list names its numbers, so it needs this. */
  @ValidateIf((add: AddPlanDayDto, value) =>
    value === undefined ? add.exercises !== undefined : value !== null,
  )
  @IsUUID('all')
  revision?: string | null;

  /** `from` is the number of an exercise in the workout; left out: the workout as it is. */
  @UnlessLeftOut()
  @IsExerciseList()
  exercises?: PlanDayRowDto[];

  /** Left out: the note of the workout. */
  @IsDayNote()
  note?: string | null;
}
