/**
 * ExerciseLibraryService: exercise search and one exercise by id.
 *
 * Our own list (exercise-list.data.ts, read through seed-catalog.ts) is the only
 * list. A search never leaves the machine and needs no key.
 *
 * Workouts saved while search still used the outside service (ExerciseDB) hold
 * its ids, which are digits. Such an id, and only such an id, gets one live read
 * when a key is set, bounded in time. Nothing of that answer is stored or kept.
 * The mobile client never holds an ExerciseDB API key.
 */

import { Injectable, NotFoundException, ServiceUnavailableException } from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Exercise, ExerciseSearchParams, ExerciseSearchResult } from './exercise.entity';
import { findSeedById, findSeedByName, searchSeed } from './seed-catalog';

const DEFAULT_PAGE = 20;
const EXERCISEDB_TIMEOUT_MS = 10_000;
/** Marks a cursor that belongs to our list. */
const LIST_PREFIX = 'seed:';
const OUTSIDE_ID = /^\d+$/;

@Injectable()
export class ExerciseLibraryService {
  private readonly apiKey: string;
  private readonly apiHost: string;

  constructor(private readonly config: ConfigService) {
    // config.get(), so the app boots without a key. A missing key is met at the
    // first read of an old outside id (fetchOutside).
    this.apiKey = this.config.get<string>('EXERCISEDB_API_KEY') ?? '';
    this.apiHost = this.config.get<string>('EXERCISEDB_API_HOST') ?? 'exercisedb.p.rapidapi.com';
  }

  /** Search our list. The cursor is an opaque place in it. */
  async searchExercises(params: ExerciseSearchParams): Promise<ExerciseSearchResult> {
    const limit = params.limit ?? DEFAULT_PAGE;
    const offset = this.decodeCursor(params.cursor);
    const { items, total } = searchSeed({ ...params, limit, offset });
    const next = offset + limit;
    return { items, nextCursor: next < total ? this.encodeCursor(next) : null, total };
  }

  /**
   * One exercise: a row of our list, or an old outside id. The multi-week builder
   * saves a word for an id ("barbell-back-squat"): that is a name of our row.
   */
  async getExerciseById(id: string): Promise<Exercise> {
    const notFound = () => new NotFoundException(`Exercise with id "${id}" not found`);
    if (!OUTSIDE_ID.test(id)) {
      const row = findSeedById(id) ?? findSeedByName(id);
      if (row) return row;
      throw notFound();
    }
    const exercise = await this.fetchOutside(id);
    // An answer without a name would be shown as an empty line in a workout.
    if (!exercise?.id || !String(exercise.name ?? '').trim()) throw notFound();
    return exercise;
  }

  private async fetchOutside(id: string): Promise<Exercise | null> {
    if (!this.apiKey) {
      // Controlled 503. Per R17 we never echo env-var names back to the client;
      // the phone reads the code.
      throw new ServiceUnavailableException({
        code: 'EXERCISEDB_NOT_CONFIGURED',
        message: 'Exercise catalog is temporarily unavailable. Please try again later.',
      });
    }
    // AbortController with a 10s deadline so a slow/hung upstream cannot
    // hold a request socket open indefinitely (F35: missing API timeout
    // on external calls). The AbortError is mapped to a sanitised 503
    // per R17 - never echo internal details to the client.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), EXERCISEDB_TIMEOUT_MS);
    try {
      const url = `https://${this.apiHost}/exercises/exercise/${encodeURIComponent(id)}`;
      const response = await fetch(url, {
        method: 'GET',
        headers: { 'x-rapidapi-key': this.apiKey, 'x-rapidapi-host': this.apiHost },
        signal: controller.signal,
      });
      if (!response.ok) throw new Error(`ExerciseDB API error ${response.status}`);
      return (await response.json()) as Exercise | null;
    } catch (e) {
      if (e instanceof Error && e.name === 'AbortError') {
        throw new ServiceUnavailableException({
          code: 'EXERCISEDB_TIMEOUT',
          message: 'Exercise library request timed out. Please try again.',
        });
      }
      throw e;
    } finally {
      clearTimeout(timeoutId);
    }
  }

  private encodeCursor(offset: number): string {
    return Buffer.from(`${LIST_PREFIX}${offset}`).toString('base64url');
  }

  /**
   * The place a cursor points to. A cursor from the time of the outside search
   * is a place in a list we no longer read, so it starts ours at the top, as
   * does one that cannot be read. An empty page would end the reader's list.
   */
  private decodeCursor(cursor = ''): number {
    const text = Buffer.from(cursor, 'base64url').toString('utf8');
    const place = /^seed:(\d{1,9})$/.exec(text);
    return place ? Number(place[1]) : 0;
  }
}
