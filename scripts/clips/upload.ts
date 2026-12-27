/**
 * scripts/clips/upload.ts (CLIP-TOOLS-BE): puts checked clips into the private bucket of the app.
 *
 *   npx ts-node scripts/clips/upload.ts <folder>        after scripts/clips/check.ts on the same folder
 *   npx ts-node scripts/clips/upload.ts --remove <ids>  takes these clips out again
 *
 * It stops when the bucket is missing or public. A clip that lies there already is not sent again, one
 * that cannot be sent leaves the older file in place, and nothing is ever deleted but what --remove names.
 * At the end it asks for one clip as a stranger would: the run fails unless that is refused.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { sumOf } from './check';
import { idsFrom, OUR_NAMES } from './clip-map';
import { main, reason, report, say, Stop } from './run';
import { BUCKET, openBucket } from './storage';

export async function upload(folder: string, print = say): Promise<void> {
  const { found, leftOut, good } = report(folder);
  if (Object.keys(good).length === 0)
    throw new Stop('no clip here has passed scripts/clips/check.ts');
  const { storage, files, filesIn } = openBucket();
  const { data: bucket, error } = await storage.getBucket(BUCKET);
  if (error) throw new Stop(`the private folder of the clips did not answer: ${reason(error)}`);
  if (bucket.public !== false)
    throw new Stop('the folder of the clips is public, nothing was loaded');

  /** Sends a file, twice if it must be, and says why it was not taken. */
  const send = async (to: string, body: Buffer, contentType: string) => {
    const how = { upsert: true, contentType, cacheControl: String(24 * 60 * 60) };
    const { error: refused } = await files.upload(to, body, how);
    const { error: again } = refused ? await files.upload(to, body, how) : { error: null };
    return again ? reason(again) : null;
  };
  const there = new Map((await filesIn('')).map((file) => [file.name, file]));
  let [loaded, unchanged, failed] = [0, 0, 0];
  for (const [id, sum] of Object.entries(good)) {
    const name = `${id}.mp4`;
    const body = readFileSync(join(folder, name));
    const old = there.get(name);
    if (sumOf(join(folder, name)) !== sum) leftOut[id] = 'it was changed after the check';
    else if (old?.sum === sum && old.size === body.length) unchanged += 1;
    else {
      const refused = await send(name, body, 'video/mp4');
      if (refused) leftOut[id] = `the storage did not take it: ${refused}`;
      if (refused) failed += 1;
      else loaded += 1;
    }
  }
  const run = `_check/run-${process.env.GITHUB_RUN_NUMBER ?? 'by-hand'}`;
  for (const sheet of readdirSync(join(folder, '.check')).filter((file) => file.endsWith('.jpg'))) {
    const refused = await send(
      `${run}/${sheet}`,
      readFileSync(join(folder, '.check', sheet)),
      'image/jpeg',
    );
    if (refused) failed += 1;
  }

  const clips = (await filesIn(''))
    .map((file) => file.name)
    .filter((name) => name.endsWith('.mp4') && OUR_NAMES.has(name.slice(0, -4)));
  const out = Object.entries(leftOut);
  for (const [id, why] of out) print(`  ${id}  left out: ${why}`);
  print(`Picture sheets: ${BUCKET}/${run}. Clips that were there already: ${unchanged}.`);
  const without = OUR_NAMES.size - clips.length;
  print(
    `Clips found: ${found}. Loaded: ${loaded}. Left out: ${out.length}. Without a clip: ${without}.`,
  );

  if (clips.length > 0) {
    const stranger = await fetch(files.getPublicUrl(clips[0]).data.publicUrl);
    await stranger.body?.cancel();
    if (stranger.status < 400 || stranger.status > 499) {
      throw new Stop(
        `a clip was not refused to a stranger (${stranger.status}), tell the operator now`,
      );
    }
  }
  if (failed > 0) throw new Stop(`${failed} files were not taken, start the run again`);
}

export async function remove(ids: string[], print = say): Promise<void> {
  const { data, error } = await openBucket().files.remove(ids.map((id) => `${id}.mp4`));
  if (error) throw error;
  print(`Taken out: ${data.length}. Were not there: ${ids.length - data.length}.`);
}

if (require.main === module) {
  void main(async ([folder, ...rest]) => {
    if (folder === '--remove') return remove(idsFrom(rest.join(' ')));
    if (!folder) throw new Stop('give the folder of the clips');
    return upload(resolve(folder));
  });
}
