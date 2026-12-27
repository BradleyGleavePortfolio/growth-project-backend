/**
 * scripts/clips/upload.ts (CLIP-TOOLS-BE): puts checked clips into the private bucket of the app.
 *
 *   npx ts-node scripts/clips/upload.ts <folder>        after scripts/clips/check.ts on the same folder
 *   npx ts-node scripts/clips/upload.ts --remove <ids>  takes these clips out, and they stay out
 *
 * It stops when the bucket is missing or public. A clip that lies there already is not sent again. Another
 * clip that lies there is left alone, and one that was taken out stays out, unless the run names its id. One
 * that cannot be sent leaves the older file in place, and nothing is ever deleted but what --remove names.
 * At the end it asks for one clip as a stranger would: the run fails unless that is refused.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { describeFailure } from '../../src/observability/log-pii';
import { sumOf } from './check';
import { idsFrom, OUR_NAMES, ours } from './clip-map';
import { main, reason, report, say, Stop } from './run';
import { BUCKET, openBucket, TAKEN_OUT } from './storage';

export async function upload(folder: string, print = say): Promise<void> {
  const { found, named, leftOut, good, jumps } = report(folder);
  const tellLeftOut = () =>
    Object.entries(leftOut).forEach(([id, why]) => print(`  ${ours(id)}  left out: ${why}`));
  if (Object.keys(good).length === 0) {
    tellLeftOut();
    throw new Stop('no clip passed the check (scripts/clips/check.ts), nothing was loaded');
  }
  const { files, filesIn } = await openBucket();

  /** Sends a file, twice if it must be, and says why it was not taken. */
  const send = async (to: string, body: Buffer, contentType: string) => {
    const how = { upsert: true, contentType, cacheControl: String(24 * 60 * 60) };
    const { error: refused } = await files.upload(to, body, how);
    const { error: again } = refused ? await files.upload(to, body, how) : { error: null };
    return again ? describeFailure(again) : null;
  };
  const there = new Map((await filesIn('')).map((file) => [file.name, file]));
  const takenOut = new Set((await filesIn(TAKEN_OUT)).map((file) => file.name));
  const back: string[] = [];
  let [loaded, unchanged, failed] = [0, 0, 0];
  for (const [id, sum] of Object.entries(good)) {
    const name = `${id}.mp4`;
    const body = readFileSync(join(folder, name));
    const old = there.get(name);
    const same = old?.sum === sum && old.size === body.length;
    if (sumOf(join(folder, name)) !== sum) leftOut[id] = 'it was changed after the check';
    else if (old && !same && !named)
      leftOut[id] = 'another clip lies there already, put its id into ids to replace it';
    else if (!old && takenOut.has(id) && !named)
      leftOut[id] = 'it was taken out before, put its id into ids to bring it back';
    else {
      const refused = same ? null : await send(name, body, 'video/mp4');
      if (refused) leftOut[id] = `the storage did not take it (${refused})`;
      if (refused) failed += 1;
      else if (same) unchanged += 1;
      else loaded += 1;
      if (named && !refused && takenOut.has(id)) back.push(`${TAKEN_OUT}/${id}`);
    }
  }
  if (back.length > 0 && (await files.remove(back)).error) failed += back.length;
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
  tellLeftOut();
  for (const id of jumps.filter((each) => !leftOut[each]))
    print(`  ${ours(id)}  look at it on the sheet: its end does not meet its start`);
  print(`Picture sheets: ${BUCKET}/${run}. Clips that were there already: ${unchanged}.`);
  const [out, without] = [Object.keys(leftOut).length, OUR_NAMES.size - clips.length];
  print(`Clips found: ${found}. Loaded: ${loaded}. Left out: ${out}. Without a clip: ${without}.`);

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

/** Leaves a note for each id first, so that no later load brings the clip back, and then takes it out. */
export async function remove(ids: string[], print = say): Promise<void> {
  const { files } = await openBucket(true);
  for (const id of ids) {
    const how = { upsert: true, contentType: 'text/plain' };
    const { error } = await files.upload(`${TAKEN_OUT}/${id}`, Buffer.from(id), how);
    if (error) throw new Stop(`nothing was taken out: ${reason(error)}`);
  }
  const { data, error } = await files.remove(ids.map((id) => `${id}.mp4`));
  if (error) throw error;
  print(`Taken out: ${data.length}. Were not there: ${ids.length - data.length}.`);
  print('They stay out until a load names them in ids:');
  ids.forEach((id) => print(`  ${ours(id)}`));
}

if (require.main === module) {
  void main(async ([folder, ...rest]) => {
    if (folder === '--remove') return remove(idsFrom(rest.join(' ')));
    if (!folder) throw new Stop('give the folder of the clips');
    return upload(resolve(folder));
  });
}
