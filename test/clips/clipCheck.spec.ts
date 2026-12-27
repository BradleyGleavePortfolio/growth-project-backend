/** CLIP-TOOLS-BE: a clip that would not play on a phone never gets into the app. */
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  truncateSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { caption, check, look, videoOf } from '../../scripts/clips/check';
import { OUR_NAMES, SELLERS } from '../../scripts/clips/clip-map';
import { report } from '../../scripts/clips/run';
import { film, newFolder, SOUND, withFilms } from './stand-ins';

jest.setTimeout(300_000);
/** Goes and comes back, so that its last picture is its first. */
const LOOP = ['-vf', 'trim=duration=2,split[a][b];[b]reverse[c];[a][c]concat'];

withFilms('each clip is looked into', () => {
  const folder = newFolder();
  const made = (name: string, more: string[] = [], size?: string, seconds?: number) =>
    film(join(folder, name), more, size, seconds);

  it('a good one passes, wide or square', async () => {
    expect(await look(made('good.mp4', LOOP))).toEqual({ faults: [], jumps: false });
    expect(await look(made('square.mp4', LOOP, '1080x1080'))).toEqual({ faults: [], jumps: false });
  });

  it('one whose end does not meet its start passes and is named', async () => {
    const cut = made('cut.mp4', ['-vf', "negate=enable='gt(t,2)'"]);
    expect(await look(cut)).toEqual({ faults: [], jumps: true });
  });

  it.each<[string, string[], string | undefined, number | undefined, string[]]>([
    ['sound', SOUND, undefined, 4, ['it has sound']],
    [
      'hevc',
      ['-c:v', 'libx265', '-x265-params', 'log-level=none'],
      undefined,
      4,
      ['saved as hevc, not h264'],
    ],
    ['colors', ['-pix_fmt', 'yuv444p'], undefined, 4, ['colors saved as yuv444p, not yuv420p']],
    ['late index', ['-movflags', '0'], undefined, 4, ['its index is at the end']],
    ['long', [], '1280x720', 40, ['40.0 s long, not 1.5 to 35']],
    ['short', [], '1280x720', 1, ['1.0 s long, not 1.5 to 35']],
    ['upright', [], '720x1280', 4, ['it is upright']],
    ['narrow', [], '640x360', 4, ['640 wide, not 720 to 1280']],
    ['large picture', [], '1920x1080', 4, ['1920 wide, not 720 to 1280']],
  ])('%s: named with its reason', async (name, more, size, seconds, faults) => {
    expect((await look(made(`${name}.mp4`, more, size, seconds))).faults).toEqual(faults);
  });

  it('one of 5 MB, a tiny one, an empty one, a broken one and no film: named with their reasons', async () => {
    const heavy = made('heavy.mp4', [
      '-vf',
      'noise=alls=80:allf=t',
      '-b:v',
      '12M',
      '-maxrate',
      '12M',
      '-bufsize',
      '1M',
    ]);
    expect((await look(heavy)).faults).toEqual([
      expect.stringMatching(/^too large, [4-9]\.\d MB$/),
    ]);
    const tiny = made('tiny.mp4', ['-vf', 'drawbox=color=white:t=fill']);
    expect((await look(tiny)).faults).toEqual([expect.stringMatching(/^too small, \d+ bytes$/)]);
    const [empty, text, broken] = ['empty.mp4', 'text.mp4', 'broken.mp4'].map((name) =>
      join(folder, name),
    );
    writeFileSync(empty, '');
    expect((await look(empty)).faults).toEqual(['it is empty']);
    writeFileSync(text, 'no film '.repeat(9000));
    expect((await look(text)).faults).toEqual(['ffprobe cannot read it']);
    copyFileSync(join(folder, 'good.mp4'), broken);
    truncateSync(broken, Math.floor(readFileSync(broken).length * 0.6));
    expect((await look(broken)).faults).toEqual(['ffmpeg cannot read it']);
  });
});

it('the film has its name under every clip, and a close one says that it is not the same', () => {
  const films = { 'push-003': 'push-up', 'bw-072': 'another-lunge' };
  const under = (id: string) => caption(id, { films, close: ['bw-072'] });
  expect(under('push-003')).toBe('push-003  Push Up\nfilm: push-up');
  expect(under('bw-072')).toMatch(/^bw-072 {2}.+\nCLOSE, not the same: another-lunge$/);
  expect(under('core-001')).toBe('core-001  Plank');
});

withFilms('a folder of clips', () => {
  it('names the bad one, lets the others go on, and makes a sheet for every 24', async () => {
    const [folder, said] = [newFolder(), [] as string[]];
    const { same, close } = SELLERS.first;
    const ids = Object.keys(same).slice(0, 25);
    const [away] = Object.keys(close);
    const good = film(join(newFolder(), 'good.mp4'), LOOP);
    for (const id of [...ids, away]) copyFileSync(good, join(folder, `${id}.mp4`));
    film(join(folder, `${ids[3]}.mp4`), [], '640x360');
    film(join(folder, `${ids[4]}.mp4`), ['-vf', "negate=enable='gt(t,2)'"]);
    writeFileSync(join(folder, 'Push Up.mp4'), 'x');
    report(folder, {
      found: 30,
      leftOut: { 'pull-999': 'before' },
      films: { ...same, ...close },
      close: [away],
    });

    await check(folder, (line) => said.push(line));
    expect(said).toContain('Files that fit no exercise: 1');
    const name = OUR_NAMES.get(ids[3]);
    expect(said).toContain(`  ${ids[3]}  ${name}  left out: 640 wide, not 720 to 1280`);
    expect(said[said.length - 1]).toBe('Clips that passed: 25. Left out: 2.');
    const after = report(folder);
    expect(after).toMatchObject({
      found: 30,
      leftOut: { 'pull-999': 'before', [ids[3]]: expect.any(String) },
    });
    expect(Object.keys(after.good)).toHaveLength(25);
    expect(after.jumps).toEqual([ids[4]]);
    expect(after.good[ids[3]]).toBeUndefined();

    const sheet = (n: number) => join(folder, '.check', `sheet-0${n}.jpg`);
    expect([1, 2, 3].map((n) => existsSync(sheet(n)))).toEqual([true, true, false]);
    expect(readFileSync(sheet(1)).subarray(0, 3).toString('hex')).toBe('ffd8ff');
  });

  it('a folder without a report, filled by hand, is checked too', async () => {
    const folder = newFolder();
    mkdirSync(folder, { recursive: true });
    film(join(folder, 'push-003.mp4'), LOOP);
    await check(folder, () => undefined);
    expect(report(folder)).toMatchObject({
      found: 1,
      good: { 'push-003': expect.stringMatching(/^[0-9a-f]{32}$/) },
    });
    expect(await videoOf(join(folder, 'push-003.mp4'))).toMatchObject({ width: 1280 });
  });
});
