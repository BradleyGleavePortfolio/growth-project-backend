/** The private bucket of the clips, asked with the client and the key of the server (CLIP-TOOLS-BE). */
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { reason, Stop } from './run';

export const BUCKET = 'exercise-clips';
/** Holds one small note, named by its id, for every clip that was taken out. */
export const TAKEN_OUT = '_out';
const PAGE = 100;

export interface Stored {
  /** Its path below the folder that was asked for. */
  name: string;
  size: number;
  /** The storage's check sum of it: MD5 for a file that was sent in one piece. */
  sum: string;
}

export interface Bucket {
  files: ReturnType<SupabaseClient['storage']['from']>;
  /** The files in `folder`, with `deep` also those in the folders inside it. */
  filesIn(folder: string, deep?: boolean): Promise<Stored[]>;
  /** A link to one file that works for an hour. */
  sign(path: string): Promise<string>;
}

/** Why the storage did not give the folder, said so that the owner knows what to change. */
function whyNot(err: { status?: number; statusCode?: string }): string {
  const status = Number(err.statusCode) || err.status;
  if (!status) {
    return 'the storage did not answer: the address in SUPABASE_URL is not the one of this project, or the project is paused';
  }
  if (status === 404) {
    return `the folder ${BUCKET} is not in the storage: the server release that makes it is not live yet, or the key is not the secret key of this project`;
  }
  if (status === 400 || status === 401 || status === 403) {
    return 'the storage refused the key: SUPABASE_SERVICE_ROLE_KEY is not the whole secret key of this project';
  }
  return `the storage of the clips: ${reason(err)}`;
}

/** Opens the folder of the clips, or says what is missing: the address, the key or the folder. */
export async function openBucket(evenPublic = false): Promise<Bucket> {
  const { SUPABASE_URL: address = '', SUPABASE_SERVICE_ROLE_KEY: key } = process.env;
  if (!URL.canParse(address) || !/^https:|^http:\/\/127\.0\.0\.1:/.test(address)) {
    throw new Stop('SUPABASE_URL is not the https address of the project');
  }
  if (!key) {
    throw new Stop(
      'the secret SUPABASE_SERVICE_ROLE_KEY is empty, docs/exercise-clips.md says where the key is found',
    );
  }
  if (key.startsWith('eyJ')) {
    throw new Stop(
      'SUPABASE_SERVICE_ROLE_KEY: this is an old key, copy the secret key that starts with sb_secret_',
    );
  }
  const { storage } = new SupabaseService().getClient();
  const { data: bucket, error: closed } = await storage.getBucket(BUCKET);
  if (closed) throw new Stop(whyNot(closed));
  if (bucket.public !== false && !evenPublic) {
    throw new Stop(`the folder ${BUCKET} is public, make it private first: nothing was loaded`);
  }
  const files = storage.from(BUCKET);

  async function filesIn(folder: string, deep = false): Promise<Stored[]> {
    const found: Stored[] = [];
    for (let offset = 0; ; offset += PAGE) {
      const { data, error } = await files.list(folder, { limit: PAGE, offset });
      if (error) throw error;
      for (const { id, name, metadata } of data) {
        const sum = String(metadata?.eTag ?? '').replace(/"/g, '');
        if (id) found.push({ name, size: Number(metadata?.size), sum });
        else if (deep) {
          const inside = await filesIn(`${folder}/${name}`, folder.split('/').length < 8);
          found.push(...inside.map((file) => ({ ...file, name: `${name}/${file.name}` })));
        }
      }
      if (data.length < PAGE) return found;
    }
  }

  async function sign(path: string): Promise<string> {
    const { data, error } = await files.createSignedUrl(path, 3600);
    if (error) throw error;
    return data.signedUrl;
  }

  return { files, filesIn, sign };
}
