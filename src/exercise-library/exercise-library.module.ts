/**
 * ExerciseLibraryModule: serves our own exercise list and exports
 * ExerciseLibraryService for injection by other modules (e.g. the workout
 * builder, which reads the name of an old outside id), and ExerciseClips for
 * the other route that answers one exercise (exercise-catalog).
 */

import { Module } from '@nestjs/common';
import { ExerciseClips } from './exercise-clips';
import { ExerciseLibraryController } from './exercise-library.controller';
import { ExerciseLibraryService } from './exercise-library.service';

@Module({
  controllers: [ExerciseLibraryController],
  providers: [ExerciseLibraryService, ExerciseClips],
  exports: [ExerciseLibraryService, ExerciseClips],
})
export class ExerciseLibraryModule {}
