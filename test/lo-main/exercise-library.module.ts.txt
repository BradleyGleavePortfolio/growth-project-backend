/**
 * ExerciseLibraryModule: serves our own exercise list and exports
 * ExerciseLibraryService for injection by other modules (e.g. the workout
 * builder, which reads the name of an old outside id).
 */

import { Module } from '@nestjs/common';
import { ExerciseLibraryController } from './exercise-library.controller';
import { ExerciseLibraryService } from './exercise-library.service';

@Module({
  controllers: [ExerciseLibraryController],
  providers: [ExerciseLibraryService],
  exports: [ExerciseLibraryService],
})
export class ExerciseLibraryModule {}
