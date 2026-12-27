import { ArrayMaxSize, ArrayMinSize, IsOptional, IsUUID } from 'class-validator';

/** Single workouts in one answer of the read, and in one removal. */
export const SINGLE_WORKOUTS_MAX = 200;

/** Exactly one of the two (PlannedWorkoutsService checks it). */
export class RemovePlannedWorkoutsDto {
  /** The client's own copy of a program: all its days that are not started. */
  @IsOptional()
  @IsUUID('all')
  program_id?: string | null;

  /** Single days on the client's plan (ClientWorkoutAssignment ids). */
  @IsOptional()
  @ArrayMinSize(1)
  @ArrayMaxSize(SINGLE_WORKOUTS_MAX)
  @IsUUID('all', { each: true })
  workout_ids?: string[] | null;
}
