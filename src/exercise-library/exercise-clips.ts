/**
 * ExerciseClips: the clip of one exercise of our list (CLIPS-ON-BE).
 *
 * A clip is the file `<id>.mp4` in the private bucket "exercise-clips", where <id> is the id in our list without
 * "seed:" (push-003.mp4 is the Push Up). There is no table and no setting: a file that lies there plays
 * (docs/exercise-clips.md). The licence of the clips forbids open addresses and any list of the files, so the only
 * answer is a signed link for one file.
 *
 * A page never fails by this and never waits long: with no file, no bucket or no answer the link is null.
 */
import { Injectable, Logger } from '@nestjs/common';
import { describeFailure } from '../observability/log-pii';
import { SupabaseService } from '../supabase/supabase.service';
import { findSeedById } from './seed-catalog';

const BUCKET = 'exercise-clips';
const LINK_SECONDS = 60 * 60;
/** How old the list of files may get before it is read again. */
const FRESH_MS = 10 * 60_000;
/** How long nobody asks again after a failed read. */
const RETRY_MS = 60_000;
/** The most a whole look costs a caller. */
const LOOK_MS = 1_500;
/** The part of it a caller waits for a read, so that an older list still has time for its link. */
const WAIT_MS = 1_000;
/** A read goes on without its callers, so that slow storage is read too. After this long it has failed. */
const READ_MS = 10_000;
const PAGE = 100;

/** What `work` answers, or `late` once `ms` are over. */
async function within<T, L>(ms: number, work: Promise<T>, late: L): Promise<T | L> {
  let timer: NodeJS.Timeout | undefined;
  const limit = new Promise<L>((done) => {
    timer = setTimeout(() => done(late), ms);
  });
  try {
    return await Promise.race([work, limit]);
  } finally {
    clearTimeout(timer);
  }
}

@Injectable()
export class ExerciseClips {
  private readonly logger = new Logger(ExerciseClips.name);
  /** The files of the last read that went well. */
  private files: ReadonlySet<string> = new Set();
  private nextRead = 0;
  private reading: Promise<void> | null = null;

  constructor(private readonly supabase: SupabaseService) {}

  /** A signed link to the clip of one row of our list ("seed:push-003"), or null. It never rejects. */
  async linkFor(id: string | null | undefined): Promise<string | null> {
    const row = id ? findSeedById(id) : null;
    if (!row) return null;
    return within(LOOK_MS, this.look(`${row.id.slice('seed:'.length)}.mp4`), null);
  }

  private async look(file: string): Promise<string | null> {
    if (!this.reading && Date.now() >= this.nextRead) {
      this.reading = this.read().finally(() => {
        this.reading = null;
      });
    }
    if (this.reading) await within(WAIT_MS, this.reading, undefined);
    return this.files.has(file) ? this.sign(file) : null;
  }

  private bucket() {
    return this.supabase.getClient().storage.from(BUCKET);
  }

  /** Reads which files there are. A failed read leaves the list as it is. */
  private async read(): Promise<void> {
    const started = Date.now();
    const stop = new AbortController();
    try {
      const files = await within(READ_MS, this.names(stop.signal), null);
      if (!files) throw new Error('no answer in time');
      this.files = files;
      this.nextRead = started + FRESH_MS;
    } catch (err) {
      stop.abort();
      this.nextRead = Date.now() + RETRY_MS;
      this.logger.warn(`exercise clips: the files were not read (${describeFailure(err)})`);
    }
  }

  private async names(signal: AbortSignal): Promise<ReadonlySet<string>> {
    const names = new Set<string>();
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await this.bucket().list('', { limit: PAGE, offset }, { signal });
      if (error) throw error;
      for (const file of data) names.add(file.name);
      if (data.length < PAGE) return names;
    }
  }

  private async sign(file: string): Promise<string | null> {
    try {
      const { data, error } = await this.bucket().createSignedUrl(file, LINK_SECONDS);
      if (error) throw error;
      return data.signedUrl;
    } catch (err) {
      this.logger.warn(`exercise clips: a file got no link (${describeFailure(err)})`);
      return null;
    }
  }
}
