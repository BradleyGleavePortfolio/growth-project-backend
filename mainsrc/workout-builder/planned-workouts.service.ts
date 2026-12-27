/**
 * COACH-REMOVES-ANY: planned work off one client's plan, whoever put it there,
 * for whoever may act for the client today (assertCanAccessClient).
 */
import { BadRequestException, Injectable } from '@nestjs/common';
import { PrismaService } from '../prisma.service';
import {
  findTakenOff,
  lockProgramForClient,
  takeOffPlan,
  TakenOff,
} from './planned-workout-removal';
import { RemovePlannedWorkoutsDto } from './planned-workouts.dto';
import { ProgramLibraryService } from './program-library.service';
import { WorkoutBuilderService } from './workout-builder.service';

@Injectable()
export class PlannedWorkoutsService {
  constructor(
    private readonly prisma: PrismaService,
    private readonly workoutBuilder: WorkoutBuilderService,
    private readonly programs: ProgramLibraryService,
  ) {}

  async remove(
    userId: string,
    clientId: string,
    dto: RemovePlannedWorkoutsDto,
    idempotencyKey: string,
  ): Promise<TakenOff> {
    const { program_id: programId, workout_ids: workoutIds } = dto;
    if (!programId === !workoutIds) {
      throw new BadRequestException({
        code: 'one_of_program_or_workouts',
        message: 'Send exactly one of program_id and workout_ids.',
      });
    }
    const actor = await this.programs.resolveActor(userId);
    await this.workoutBuilder.assertCanAccessClient(actor.id, clientId);
    const asked = programId
      ? { key: idempotencyKey, program_id: programId }
      : { key: idempotencyKey, workout_ids: workoutIds ?? [] };
    return this.prisma.$transaction(async (tx) => {
      const copy = programId
        ? await tx.workoutProgram.findUnique({
            where: { id: programId },
            select: { cloned_from_id: true },
          })
        : null;
      // The lock an assign of the same master takes; single workouts have no master.
      await lockProgramForClient(tx, copy?.cloned_from_id ?? clientId, clientId);
      return (
        (await findTakenOff(tx, actor.id, clientId, asked)) ??
        takeOffPlan(
          tx,
          { actorId: actor.id, tenantId: actor.tenantId, clientId },
          programId ? { programIds: [programId] } : { workoutIds: workoutIds ?? [] },
          asked,
        )
      );
    });
  }
}
