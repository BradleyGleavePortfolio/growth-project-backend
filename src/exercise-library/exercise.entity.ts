/**
 * Exercise: one exercise as the API answers it.
 *
 * This is a value object, not a Prisma model. The exercises are our own list
 * (exercise-list.data.ts), served by ExerciseLibraryService. The fields from
 * `aliases` on belong to that list; a row read by an old id from the outside
 * service (ExerciseDB) does not have them.
 */
import type { ExerciseListRow } from './exercise-list.data';

export interface Exercise extends Partial<
  Pick<
    ExerciseListRow,
    'aliases' | 'group' | 'level' | 'unit' | 'per_side' | 'injury_areas' | 'coach_only'
  >
> {
  /** `seed:<id>` for a row of our list; a bare number is an old outside id. */
  id: string;
  /** Display name, title-cased. */
  name: string;
  /** Part of the body it is listed under (e.g. "chest", "upper legs"). */
  bodyPart: string;
  /** Equipment required (e.g. "barbell", "dumbbell", "body weight"). */
  equipment: string;
  /** Primary muscle worked (e.g. "pectorals", "quads"). */
  target: string;
  /** Secondary muscles engaged. */
  secondaryMuscles: string[];
  /** Step-by-step instructions. */
  instructions: string[];
  /** Animated picture. Empty for a row of our list. */
  gifUrl: string;
  /** A video: for a row of our list the signed link to its clip (ExerciseClips), when there is one. */
  video_url?: string | null;
  /** Where `video_url` comes from: 'own' for a clip of ours. */
  video_provider?: string | null;
}

/** Paginated search result returned to callers. */
export interface ExerciseSearchResult {
  items: Exercise[];
  /** Opaque cursor for the next page; null when exhausted. */
  nextCursor: string | null;
  total: number;
}

/** Parameters accepted by ExerciseLibraryService.searchExercises(). */
export interface ExerciseSearchParams {
  /** Typed text: name, other names, muscle, body part and equipment. */
  q?: string;
  /** Filter by body part or main muscle. */
  muscleGroup?: string;
  /** Filter by equipment. */
  equipment?: string;
  /** Maximum items to return per page (default 20, max 500: the whole list). */
  limit?: number;
  /** Pagination cursor returned by a prior call. */
  cursor?: string;
}
