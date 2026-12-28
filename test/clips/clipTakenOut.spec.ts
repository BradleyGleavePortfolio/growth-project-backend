/**
 * CLIP-TOOLS-BE, seat LS round 1, B1: docs/exercise-clips.md step 5 takes a wrong clip out, step 3 loads the rest.
 * The next load finds the same film for the same exercise and puts the wrong clip back, and says only "Loaded: N".
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sumOf } from '../../scripts/clips/check';
import { idsFrom } from '../../scripts/clips/clip-map';
import { report } from '../../scripts/clips/run';
import { remove, upload } from '../../scripts/clips/upload';
import { newFolder, Storage } from './stand-ins';

const storage = new Storage();
beforeEach(() => storage.start());
afterEach(() => storage.stop());

/** A folder as scripts/clips/check.ts leaves it: the same films give the same clips each time. */
function checked(ids: string[]): string {
  const folder = newFolder();
  const good: Record<string, string> = {};
  for (const id of ids) {
    writeFileSync(join(folder, `${id}.mp4`), `the clip of ${id}`);
    good[id] = sumOf(join(folder, `${id}.mp4`));
  }
  report(folder, { found: ids.length, good });
  return folder;
}
const quiet = () => undefined;
const clips = () => [...storage.files.keys()].filter((name) => !name.includes('/')).sort();

it('a wrong clip that was taken out does not come back when the rest is loaded', async () => {
  await upload(checked(['push-003', 'core-001']), quiet);
  await remove(idsFrom('push-003'), quiet);
  expect(clips()).toEqual(['core-001.mp4']);

  await upload(checked(['push-003', 'core-001', 'pull-001']), quiet);
  expect(clips()).toEqual(['core-001.mp4', 'pull-001.mp4']);
});
