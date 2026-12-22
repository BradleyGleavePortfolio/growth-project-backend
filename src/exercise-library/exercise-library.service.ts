/**
 * ExerciseLibraryService — bridges the Growth Project backend to the
 * ExerciseDB RapidAPI catalog.
 *
 * Caching strategy:
 *   • When REDIS_URL is set the service caches via ioredis with a 5-minute TTL.
 *   • When REDIS_URL is absent it falls back to an in-process LRU map (max 500
 *     entries, 5-minute TTL) so development environments and preview deploys
 *     work without Redis.
 *
 * Cache key format: `exercisedb:<sha256 of sorted query-param string>`
 *
 * Built-in list (SEED-FALLBACK-BE): a search that ExerciseDB fails, or finds
 * nothing for, is answered from seed-catalog.ts in the same shape.
 *
 * All network traffic to ExerciseDB goes through this service.  The mobile
 * client never holds an ExerciseDB API key.
 */

import {
  Injectable,
  Logger,
  NotFoundException,
  OnModuleInit,
  ServiceUnavailableException,
} from '@nestjs/common';
import { ConfigService } from '@nestjs/config';
import { Exercise, ExerciseSearchParams, ExerciseSearchResult } from './exercise.entity';
import * as crypto from 'crypto';
import { findSeedById, searchSeed } from './seed-catalog';

/** In-memory LRU cache entry. */
interface CacheEntry {
  value: string;
  expiresAt: number;
}

const CACHE_TTL_MS = 5 * 60 * 1000; // 5 minutes
const LRU_MAX_SIZE = 500;
const EXERCISEDB_TIMEOUT_MS = 10_000;
// After a failed search ExerciseDB is not asked again for this long, so a used-up
// quota or a hung service is not asked on every letter (same pattern as
// CONNECT_NOT_READY_SYNC_COOLDOWN_MS). Searches meanwhile use the built-in list.
const FAILED_SEARCH_PAUSE_MS = 60_000;
/** Marks a cursor that continues in the built-in list; an ExerciseDB cursor is a bare number. */
const SEED_CURSOR_PREFIX = 'seed:';

/** An answer ExerciseDB gave that cannot be used. Its status is all a log line may hold. */
class ExerciseDbAnswerError extends Error {
  constructor(
    readonly upstreamStatus: number,
    detail: string,
  ) {
    super(`ExerciseDB API error ${upstreamStatus}: ${detail}`);
  }
}

@Injectable()
export class ExerciseLibraryService implements OnModuleInit {
  private readonly logger = new Logger(ExerciseLibraryService.name);
  private readonly apiKey: string;
  private readonly apiHost: string;
  private readonly baseUrl: string;

  /** In-memory LRU (insertion-order Map). Used when Redis is unavailable. */
  private readonly lru = new Map<string, CacheEntry>();

  /** ioredis client — populated in onModuleInit() if REDIS_URL is set. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  private redis: any | null = null;

  /** Searches before this time (ms) do not ask ExerciseDB. Set by a failed search. */
  private askAgainAt = 0;

  constructor(private readonly config: ConfigService) {
    // Use config.get() so the OpenAPI test (which boots AppModule without all
    // env vars set) does not throw during DI construction. A missing key is
    // caught at the first actual API call in fetchApi().
    this.apiKey = this.config.get<string>('EXERCISEDB_API_KEY') ?? '';
    this.apiHost = this.config.get<string>('EXERCISEDB_API_HOST') ?? 'exercisedb.p.rapidapi.com';
    this.baseUrl = `https://${this.apiHost}`;
  }

  async onModuleInit(): Promise<void> {
    const redisUrl = this.config.get<string>('REDIS_URL');
    if (redisUrl) {
      try {
        // Dynamic import so the module compiles even if ioredis is absent.
        // eslint-disable-next-line @typescript-eslint/no-require-imports
        const { default: Redis } = await import('ioredis');
        this.redis = new Redis(redisUrl, { lazyConnect: true });
        await this.redis.connect();
        this.logger.log('ExerciseLibraryService: Redis cache connected');
      } catch (err) {
        this.logger.warn(
          'ExerciseLibraryService: Redis unavailable, falling back to in-memory LRU',
          err,
        );
        this.redis = null;
      }
    } else {
      this.logger.log('ExerciseLibraryService: No REDIS_URL — using in-memory LRU cache');
    }
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Public API
  // ─────────────────────────────────────────────────────────────────────────

  /**
   * Search the ExerciseDB catalog, or the built-in list when ExerciseDB fails
   * or finds nothing.  Returns a paginated result set.
   * Cursor is an opaque base64-encoded offset integer, marked when it belongs
   * to the built-in list.
   */
  async searchExercises(params: ExerciseSearchParams): Promise<ExerciseSearchResult> {
    const limit = Math.min(params.limit ?? 20, 100);
    const { offset, builtIn } = this.decodeCursor(params.cursor);
    if (builtIn) return this.searchBuiltIn(params, limit, offset);

    const cacheKey = this.buildCacheKey('search', { ...params, limit, offset });
    const cached = await this.getCache<ExerciseSearchResult>(cacheKey);
    if (cached) return cached;

    // An ExerciseDB offset means nothing in the built-in list: start at its top.
    if (Date.now() < this.askAgainAt) return this.searchBuiltIn(params, limit, 0);
    let result: ExerciseSearchResult;
    try {
      result = await this.searchExerciseDb(params, limit, offset);
    } catch (err) {
      this.askAgainAt = Date.now() + FAILED_SEARCH_PAUSE_MS;
      const status = err instanceof ExerciseDbAnswerError ? err.upstreamStatus : 'none';
      this.logger.warn(`Exercise search answered from the built-in list, status=${status}`);
      // Not cached: a service that is back is seen as soon as the pause ends.
      return this.searchBuiltIn(params, limit, 0);
    }
    if (offset === 0 && result.items.length === 0) result = this.searchBuiltIn(params, limit, 0);
    await this.setCache(cacheKey, result);
    return result;
  }

  private searchBuiltIn(
    params: ExerciseSearchParams,
    limit: number,
    offset: number,
  ): ExerciseSearchResult {
    const { items, total } = searchSeed({ ...params, limit, offset });
    const next = offset + limit;
    const nextCursor = next < total ? this.encodeCursor(next, SEED_CURSOR_PREFIX) : null;
    return { items, nextCursor, total };
  }

  private async searchExerciseDb(
    params: ExerciseSearchParams,
    limit: number,
    offset: number,
  ): Promise<ExerciseSearchResult> {
    let exercises: Exercise[] = [];

    if (params.q) {
      // ExerciseDB search by name
      const raw = await this.fetchList(
        `/exercises/name/${encodeURIComponent(params.q.toLowerCase())}`,
        { limit: String(100), offset: String(0) },
      );
      exercises = raw;
    } else if (params.muscleGroup) {
      const raw = await this.fetchList(
        `/exercises/bodyPart/${encodeURIComponent(params.muscleGroup.toLowerCase())}`,
        { limit: String(100), offset: String(0) },
      );
      exercises = raw;
    } else if (params.equipment) {
      const raw = await this.fetchList(
        `/exercises/equipment/${encodeURIComponent(params.equipment.toLowerCase())}`,
        { limit: String(100), offset: String(0) },
      );
      exercises = raw;
    } else {
      // Unfiltered browse — use offset pagination directly
      const raw = await this.fetchList('/exercises', {
        limit: String(limit),
        offset: String(offset),
      });
      const nextCursor = raw.length === limit ? this.encodeCursor(offset + limit) : null;
      return {
        items: raw,
        nextCursor,
        total: raw.length, // ExerciseDB doesn't return total count on unfiltered
      };
    }

    // Apply equipment filter on top of name/muscleGroup results
    if (params.equipment && params.q) {
      const eq = params.equipment.toLowerCase();
      exercises = exercises.filter((e) => e.equipment.toLowerCase() === eq);
    }
    if (params.muscleGroup && params.q) {
      const mg = params.muscleGroup.toLowerCase();
      exercises = exercises.filter(
        (e) => e.bodyPart.toLowerCase() === mg || e.target.toLowerCase() === mg,
      );
    }

    const total = exercises.length;
    const page = exercises.slice(offset, offset + limit);
    const nextCursor = offset + limit < total ? this.encodeCursor(offset + limit) : null;

    return { items: page, nextCursor, total };
  }

  /** Fetch a single exercise by ExerciseDB id. */
  async getExerciseById(id: string): Promise<Exercise> {
    // UX-WORKOUT-124: `seed:` ids come from the in-process seed catalog and
    // never exist upstream; answer them locally (was a 503 without an
    // ExerciseDB key and a 404 with one), so the client can show the real
    // exercise name on a coach-assigned workout.
    const seed = findSeedById(id);
    if (seed) return seed;
    const cacheKey = this.buildCacheKey('byId', { id });
    const cached = await this.getCache<Exercise>(cacheKey);
    if (cached) return cached;

    const exercise = await this.fetchApi<Exercise>(`/exercises/exercise/${encodeURIComponent(id)}`);
    if (!exercise || !exercise.id) {
      throw new NotFoundException(`Exercise with id "${id}" not found`);
    }
    await this.setCache(cacheKey, exercise);
    return exercise;
  }

  // ─────────────────────────────────────────────────────────────────────────
  // Internal helpers
  // ─────────────────────────────────────────────────────────────────────────

  private async fetchList(path: string, query: Record<string, string>): Promise<Exercise[]> {
    const body = await this.fetchApi<unknown>(path, query);
    if (!Array.isArray(body)) throw new ExerciseDbAnswerError(200, 'not a list');
    return body;
  }

  private async fetchApi<T>(path: string, query: Record<string, string> = {}): Promise<T> {
    if (!this.apiKey) {
      // Controlled 503. searchExercises catches every error thrown here and
      // answers from the built-in list, so a client sees this only on a
      // single exercise by id that is not a built-in row. Per R17 we never
      // echo env-var names back to the client — use a stable error code
      // instead.
      throw new ServiceUnavailableException({
        code: 'EXERCISEDB_NOT_CONFIGURED',
        message: 'Exercise catalog is temporarily unavailable. Please try again later.',
      });
    }
    const url = new URL(`${this.baseUrl}${path}`);
    for (const [k, v] of Object.entries(query)) {
      url.searchParams.set(k, v);
    }

    // AbortController with a 10s deadline so a slow/hung upstream cannot
    // hold a request socket open indefinitely (F35: missing API timeout
    // on external calls). The AbortError is mapped to a sanitised 503
    // per R17 — never echo internal details to the client.
    const controller = new AbortController();
    const timeoutId = setTimeout(() => controller.abort(), EXERCISEDB_TIMEOUT_MS);
    try {
      const response = await fetch(url.toString(), {
        method: 'GET',
        headers: {
          'x-rapidapi-key': this.apiKey,
          'x-rapidapi-host': this.apiHost,
        },
        signal: controller.signal,
      });

      if (!response.ok) {
        const body = await response.text().catch(() => '');
        throw new ExerciseDbAnswerError(response.status, body.slice(0, 200));
      }

      return (await response.json()) as T;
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

  private buildCacheKey(prefix: string, params: Record<string, unknown>): string {
    const sorted = JSON.stringify(
      Object.fromEntries(
        Object.entries(params)
          .filter(([, v]) => v !== undefined && v !== null)
          .sort(([a], [b]) => a.localeCompare(b)),
      ),
    );
    const hash = crypto.createHash('sha256').update(sorted).digest('hex').slice(0, 16);
    return `exercisedb:${prefix}:${hash}`;
  }

  private encodeCursor(offset: number, prefix = ''): string {
    return Buffer.from(`${prefix}${offset}`).toString('base64url');
  }

  private decodeCursor(cursor = ''): { offset: number; builtIn: boolean } {
    try {
      const text = Buffer.from(cursor, 'base64url').toString('utf8');
      const builtIn = text.startsWith(SEED_CURSOR_PREFIX);
      const digits = builtIn ? text.slice(SEED_CURSOR_PREFIX.length) : text;
      return { offset: parseInt(digits, 10) || 0, builtIn };
    } catch {
      return { offset: 0, builtIn: false };
    }
  }

  private async getCache<T>(key: string): Promise<T | null> {
    try {
      if (this.redis) {
        const raw = await this.redis.get(key);
        return raw ? (JSON.parse(raw) as T) : null;
      }
      const entry = this.lru.get(key);
      if (!entry) return null;
      if (Date.now() > entry.expiresAt) {
        this.lru.delete(key);
        return null;
      }
      return JSON.parse(entry.value) as T;
    } catch {
      return null;
    }
  }

  private async setCache(key: string, value: unknown): Promise<void> {
    const serialised = JSON.stringify(value);
    try {
      if (this.redis) {
        await this.redis.set(key, serialised, 'PX', CACHE_TTL_MS);
        return;
      }
      // LRU eviction — remove oldest entry when at capacity
      if (this.lru.size >= LRU_MAX_SIZE) {
        const oldest = this.lru.keys().next().value;
        if (oldest !== undefined) this.lru.delete(oldest);
      }
      this.lru.set(key, { value: serialised, expiresAt: Date.now() + CACHE_TTL_MS });
    } catch {
      // Cache write failure is non-fatal.
    }
  }
}
