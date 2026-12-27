/**
 * ExerciseLibraryController - search in our own exercise list, and one exercise by id.
 *
 * All routes are protected by the global JwtAuthGuard; no @Public() decorator.
 *
 * Routes:
 *   GET /exercises/search   - paginated search with optional filters
 *   GET /exercises/:id      - one exercise: `seed:<id>` from our list, or an old
 *                             ExerciseDB id a saved workout still holds. A row
 *                             of our list carries the link to its clip, if any
 */

import {
  Controller,
  Get,
  Optional,
  Param,
  Query,
  ParseIntPipe,
  DefaultValuePipe,
  BadRequestException,
} from '@nestjs/common';
import {
  ApiBearerAuth,
  ApiOperation,
  ApiParam,
  ApiQuery,
  ApiResponse,
  ApiTags,
} from '@nestjs/swagger';
import { ExerciseClips } from './exercise-clips';
import { ExerciseLibraryService } from './exercise-library.service';
import { ExerciseSearchResult, Exercise } from './exercise.entity';

@ApiTags('exercises')
@ApiBearerAuth()
@Controller('exercises')
export class ExerciseLibraryController {
  constructor(
    private readonly exerciseLibrary: ExerciseLibraryService,
    @Optional() private readonly clips?: ExerciseClips,
  ) {}

  /**
   * Search our own list. limit=500 answers the whole list in one read, for a
   * phone that keeps it offline.
   */
  @Get('search')
  @ApiOperation({
    summary: 'Search the exercise list by name and/or filter by muscle group / equipment.',
    description:
      'Our own list only: no outside service is asked. Best match first; with nothing typed, the order of the list.',
  })
  @ApiQuery({
    name: 'q',
    required: false,
    description: 'Typed text: name, other names, muscle, body part or equipment.',
  })
  @ApiQuery({
    name: 'muscleGroup',
    required: false,
    description: 'Filter by body part (e.g. chest, back, legs).',
  })
  @ApiQuery({
    name: 'equipment',
    required: false,
    description: 'Filter by equipment (e.g. barbell, dumbbell, body weight).',
  })
  @ApiQuery({
    name: 'limit',
    required: false,
    description: 'Page size 1-500 (default 20). 500 answers the whole list.',
  })
  @ApiQuery({
    name: 'cursor',
    required: false,
    description: 'Opaque pagination cursor returned by a prior response.',
  })
  @ApiResponse({ status: 200, description: 'Paginated search result.' })
  @ApiResponse({ status: 400, description: 'limit out of range.' })
  async search(
    @Query('q') q?: string,
    @Query('muscleGroup') muscleGroup?: string,
    @Query('equipment') equipment?: string,
    @Query('limit', new DefaultValuePipe(20), ParseIntPipe) limit?: number,
    @Query('cursor') cursor?: string,
  ): Promise<ExerciseSearchResult> {
    if (limit !== undefined && (limit < 1 || limit > 500)) {
      throw new BadRequestException('limit must be between 1 and 500');
    }
    return this.exerciseLibrary.searchExercises({
      q: q?.trim() || undefined,
      muscleGroup: muscleGroup?.trim() || undefined,
      equipment: equipment?.trim() || undefined,
      limit,
      cursor,
    });
  }

  @Get(':id')
  @ApiOperation({
    summary: 'Retrieve a single exercise by its id.',
  })
  @ApiParam({ name: 'id', description: 'seed:<id> or a name from our list, or an old outside id.' })
  @ApiResponse({ status: 200, description: 'Exercise found.' })
  @ApiResponse({ status: 404, description: 'Exercise not found.' })
  @ApiResponse({ status: 503, description: 'An old outside id, and the outside service is off.' })
  async getById(@Param('id') id: string): Promise<Exercise> {
    const exercise = await this.exerciseLibrary.getExerciseById(id);
    // Here and not in the service: the workout builder reads many rows at once there, with a deadline.
    const link = await this.clips?.linkFor(exercise.id);
    return link ? { ...exercise, video_url: link, video_provider: 'own' } : exercise;
  }
}
