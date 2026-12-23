import { ArrayMaxSize, ArrayMinSize, IsOptional, IsUUID } from 'class-validator';

/** Exactly one of the two (PlannedWorkoutsService checks it). */
export class RemovePlannedWorkoutsDto {
  /** The client's own copy of a program: all its days that are not started. */
  @IsOptional()
  @IsUUID('all')
  program_id?: string | null;

  /** Single days on the client's plan (ClientWorkoutAssignment ids). */
  @IsOptional()
  @ArrayMinSize(1)
  @ArrayMaxSize(200)
  @IsUUID('all', { each: true })
  workout_ids?: string[] | null;
}
