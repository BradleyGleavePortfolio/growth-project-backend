import { Transform, Type } from 'class-transformer';
import {
  ArrayMaxSize,
  ArrayMinSize,
  ArrayUnique,
  IsArray,
  IsIn,
  IsInt,
  IsNotEmpty,
  IsNumber,
  IsObject,
  IsOptional,
  IsString,
  IsUUID,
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
  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @ArrayUnique((row: PlanDayRowDto) => row.from ?? row)
  @IsObject({ each: true })
  @ValidateNested({ each: true })
  @Type(() => PlanDayRowDto)
  exercises?: PlanDayRowDto[];

  @IsOptional()
  @Trimmed()
  @IsString()
  @MaxLength(COACH_TEXT_MAX)
  note?: string | null;

  /** The other days the change goes on to, by their ids: the ones the coach was shown, never the day of the path. */
  @ValidateIf((_day, value) => value !== undefined)
  @IsArray()
  @ArrayMaxSize(200)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  also?: string[];
}

/** POST /coach/clients/:clientId/plan-days/undo: a change by its `change_id`, and the days it was sent to. */
export class UndoPlanDaysDto {
  @IsUUID('all')
  change_id!: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(201)
  @ArrayUnique()
  @IsUUID('all', { each: true })
  ids!: string[];
}
