/** CLIP-TOOLS-BE: checked clips go into the private bucket, and nothing that lies there is ever lost by it. */
import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { sumOf } from '../../scripts/clips/check';
import { idsFrom, OUR_NAMES } from '../../scripts/clips/clip-map';
import { report } from '../../scripts/clips/run';
import { remove, upload } from '../../scripts/clips/upload';
import { newFolder, Storage } from './stand-ins';

const storage = new Storage();
const { GITHUB_RUN_NUMBER } = process.env;
beforeEach(() => {
  delete process.env.GITHUB_RUN_NUMBER; // here by hand, also on GitHub's machine
  return storage.start();
});
afterEach(async () => {
  if (GITHUB_RUN_NUMBER) process.env.GITHUB_RUN_NUMBER = GITHUB_RUN_NUMBER;
  await storage.stop();
  Object.assign(storage, new Storage());
});

/** A folder as scripts/clips/check.ts leaves it. */
function checked(
  ids: string[],
  more: { found?: number; leftOut?: Record<string, string> } = {},
): string {
  const folder = newFolder();
  const good: Record<string, string> = {};
  for (const id of ids) {
    writeFileSync(join(folder, `${id}.mp4`), `the clip of ${id}`);
    good[id] = sumOf(join(folder, `${id}.mp4`));
  }
  report(folder, { found: ids.length, good, ...more });
  writeFileSync(join(folder, '.check', 'sheet-01.jpg'), 'a sheet');
  return folder;
}
const load = async (folder: string) => {
  const said: string[] = [];
  const failure = await upload(folder, (line) => said.push(line)).then(
    () => null,
    (err: Error) => err.message,
  );
  return { said, last: said[said.length - 1], failure };
};
const clips = () => [...storage.files.keys()].filter((name) => !name.includes('/')).sort();

describe('loading', () => {
  it('loads the clips and the sheets, private and with a day in the cache, and a second run loads none', async () => {
    const folder = checked(['push-003', 'core-001'], {
      found: 3,
      leftOut: { 'pull-001': 'it has sound' },
    });
    const one = await load(folder);
    expect(one.failure).toBeNull();
    expect(one.said).toEqual([
      '  pull-001  left out: it has sound',
      'Picture sheets: exercise-clips/_check/run-by-hand. Clips that were there already: 0.',
      `Clips found: 3. Loaded: 2. Left out: 1. Without a clip: ${OUR_NAMES.size - 2}.`,
    ]);
    expect(clips()).toEqual(['core-001.mp4', 'push-003.mp4']);
    expect(storage.files.get('push-003.mp4')?.toString()).toBe('the clip of push-003');
    expect(storage.files.has('_check/run-by-hand/sheet-01.jpg')).toBe(true);
    expect(storage.heads[0]).toMatchObject({
      'content-type': 'video/mp4',
      'cache-control': 'max-age=86400',
      'x-upsert': 'true',
    });

    storage.sent = [];
    const two = await load(folder);
    expect(two.last).toBe(
      `Clips found: 3. Loaded: 0. Left out: 1. Without a clip: ${OUR_NAMES.size - 2}.`,
    );
    expect(storage.sent).toEqual(['_check/run-by-hand/sheet-01.jpg']);
    expect(storage.deleted).toEqual([]);
  });

  it('a changed clip takes the place of the old one, every other file stays', async () => {
    storage.files.set('push-003.mp4', Buffer.from('an older clip'));
    storage.files.set('legs-001.mp4', Buffer.from('put in by hand'));
    storage.files.set('_in/push-up.mp4', Buffer.from('a source'));
    expect((await load(checked(['push-003']))).failure).toBeNull();
    expect(storage.files.get('push-003.mp4')?.toString()).toBe('the clip of push-003');
    expect(storage.files.get('legs-001.mp4')?.toString()).toBe('put in by hand');
    expect(storage.files.has('_in/push-up.mp4')).toBe(true);
    expect(storage.deleted).toEqual([]);
  });

  it('the failure of one keeps the older file and the rest, and the run says so', async () => {
    storage.files.set('push-003.mp4', Buffer.from('an older clip'));
    storage.refuses.add('push-003.mp4');
    const { said, last, failure } = await load(checked(['push-003', 'core-001']));
    expect(clips()).toEqual(['core-001.mp4', 'push-003.mp4']);
    expect(storage.files.get('push-003.mp4')?.toString()).toBe('an older clip');
    expect(said[0]).toMatch(
      /^ {2}push-003 {2}left out: the storage did not take it: error=\w+ status=500/,
    );
    expect(last).toContain('Loaded: 1. Left out: 1.');
    expect(failure).toBe('1 files were not taken, start the run again');
    expect(said.join('\n')).not.toMatch(/apikey|127\.0\.0\.1|the-key/);
  });

  it.each([
    ['public', { isPublic: true }, 'the folder of the clips is public, nothing was loaded'],
    ['missing', { isMissing: true }, 'the private folder of the clips did not answer: error='],
  ])('a %s bucket stops the run before anything is sent', async (_, state, why) => {
    Object.assign(storage, state);
    const { failure } = await load(checked(['push-003']));
    expect(failure).toContain(why);
    expect(failure).not.toMatch(/apikey|127\.0\.0\.1/);
    expect(storage.sent).toEqual([]);
  });

  it('fails loudly when a stranger gets a clip by its public address', async () => {
    storage.isOpen = true;
    const { failure } = await load(checked(['push-003']));
    expect(failure).toBe('a clip was not refused to a stranger (200), tell the operator now');
  });

  it('sends only what passed the check and is still the same', async () => {
    const folder = checked(['push-003', 'core-001']);
    writeFileSync(join(folder, 'core-001.mp4'), 'another film');
    writeFileSync(join(folder, 'legs-001.mp4'), 'never checked');
    expect((await load(folder)).said[0]).toBe(
      '  core-001  left out: it was changed after the check',
    );
    expect(clips()).toEqual(['push-003.mp4']);
    expect((await load(newFolder())).failure).toBe(
      'no clip here has passed scripts/clips/check.ts',
    );
    expect(readFileSync(join(folder, 'core-001.mp4'), 'utf8')).toBe('another film');
  });
});

describe('taking clips out', () => {
  it('takes out the named ones and nothing else', async () => {
    for (const name of ['push-003.mp4', 'core-001.mp4', '_check/run-1/sheet-01.jpg']) {
      storage.files.set(name, Buffer.from('x'));
    }
    const said: string[] = [];
    await remove(idsFrom('push-003, pull-001'), (line) => said.push(line));
    expect(said).toEqual(['Taken out: 1. Were not there: 1.']);
    expect(storage.deleted).toEqual(['push-003.mp4']);
    expect([...storage.files.keys()]).toEqual(['core-001.mp4', '_check/run-1/sheet-01.jpg']);
  });
});
