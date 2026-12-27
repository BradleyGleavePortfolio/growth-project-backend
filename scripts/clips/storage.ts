/** The private bucket of the clips, asked with the client and the key of the server (CLIP-TOOLS-BE). */
import type { SupabaseClient } from '@supabase/supabase-js';
import { SupabaseService } from '../../src/supabase/supabase.service';
import { Stop } from './run';

export const BUCKET = 'exercise-clips';
const PAGE = 100;

export interface Stored {
  /** Its path below the folder that was asked for. */
  name: string;
  size: number;
  /** The storage's check sum of it: MD5 for a file that was sent in one piece. */
  sum: string;
}

export interface Bucket {
  storage: SupabaseClient['storage'];
  files: ReturnType<SupabaseClient['storage']['from']>;
  /** The files in `folder`, with `deep` also those in the folders inside it. */
  filesIn(folder: string, deep?: boolean): Promise<Stored[]>;
  /** A link to one file that works for an hour. */
  sign(path: string): Promise<string>;
}

export function openBucket(): Bucket {
  for (const name of ['SUPABASE_URL', 'SUPABASE_SERVICE_ROLE_KEY']) {
    if (!process.env[name]) throw new Stop(`the secret ${name} is empty`);
  }
  const { storage } = new SupabaseService().getClient();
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

  return { storage, files, filesIn, sign };
}
