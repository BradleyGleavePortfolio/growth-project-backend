/**
 * CLIP-TOOLS-BE, review round 1: the two ways a wrong movement comes to stand beside an exercise.
 * No film and no ffmpeg are needed here.
 */
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXERCISE_LIST } from '../../src/exercise-library/exercise-list.data';
import { sumOf } from '../../scripts/clips/check';
import { idsFrom, SELLERS } from '../../scripts/clips/clip-map';
import { report } from '../../scripts/clips/run';
import { remove, upload } from '../../scripts/clips/upload';
import { newFolder, Storage } from './stand-ins';

const storage = new Storage();
beforeAll(() => storage.start());
afterAll(() => storage.stop());

/** A folder as scripts/clips/check.ts leaves it. */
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

describe('a clip the owner took out', () => {
  it('stays out when the next, larger load runs, and that load names it', async () => {
    const said: string[] = [];
    const say = (line: string) => void said.push(line);
    await upload(checked(['push-003', 'core-001']), say); // do = load, which = house
    await remove(idsFrom('push-003'), say); // do = remove, ids = push-003
    said.length = 0;
    await upload(checked(['push-003', 'core-001', 'pull-001']), say); // do = load, which = same
    expect([...storage.files.keys()].filter((name) => name.endsWith('.mp4')).sort()).toEqual([
      'core-001.mp4',
      'pull-001.mp4',
    ]);
    expect(said.join('\n')).toContain('push-003');
  });
});

/** Our id, the film the list calls "same", and what that film shows by the seller's own public words. */
const OTHER_MOVEMENTS: [string, string, string, RegExp][] = [
  ['push-005', 'standing-dumbbell-overhead-press', 'standing', /Sit on a bench/],
  ['core-005', 'pallof-press', 'a band', /to a cable/],
  ['cardio-013', 'hill-climb-repeats', 'riding a bike', /Run up/],
  ['mob-041', 'heel-and-toe-walks', 'on the toes, then on the heels', /heel touches the toes/],
  ['mob-024', 'hip-circles', 'the pelvis, both feet planted', /Stand on one leg/],
  ['legs-067', 'pause-squat', 'no bar', /Rest the bar/],
  ['legs-020', 'good-mornings', 'no bar', /Rest the bar/],
  ['legs-031', 'band-squat', 'a loop above the knees', /Stand on the band/],
  ['legs-060', 'band-leg-curl', 'lying face down', /Stand tall/],
  ['legs-005', 'lunge-walking', 'no dumbbells', /a dumbbell in each hand/],
  ['push-026', 'landmine-press', 'both hands', /at one shoulder/],
  ['push-027', 'two-arm-kettlebell-military-press', 'two kettlebells', /Hold a kettlebell/],
  ['push-028', 'z-press', 'two dumbbells', /the bar at the shoulders/],
];

describe('a film marked "same" shows what the steps on the page of its exercise say', () => {
  it.each(OTHER_MOVEMENTS)('%s is not %s (%s)', (id, film, _shows, ourStep) => {
    const steps = EXERCISE_LIST.find((row) => row.id === id)?.instructions.join(' ');
    expect(steps).toMatch(ourStep);
    expect(SELLERS.first.same[id]).not.toBe(film);
  });
});
