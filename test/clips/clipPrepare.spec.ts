/** CLIP-TOOLS-BE: the clips are made out of the seller's files, whatever those are called and wherever they lie. */
import { execFileSync } from 'node:child_process';
import {
  existsSync,
  readdirSync,
  readFileSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { look, sumOf, videoOf } from '../../scripts/clips/check';
import { SELLERS } from '../../scripts/clips/clip-map';
import { filmsIn, LIMITS, placeFor } from '../../scripts/clips/films';
import { prepare } from '../../scripts/clips/prepare';
import { report } from '../../scripts/clips/run';
import { film, newFolder, SOUND, withFilms, zip } from './stand-ins';

jest.setTimeout(300_000);
const { first } = SELLERS;
const quiet = () => undefined;
const only = (which: string) => ['--only', which];
const saved = async (from: string, limits = LIMITS) => {
  const [work, to] = [newFolder(), newFolder()];
  const films = await filmsIn(from, work, limits);
  return Promise.all(
    films.map(async ({ label, save }, n) => {
      const path = placeFor(to, n, label, 'a film');
      await save(path);
      return [label, readFileSync(path, 'utf8')];
    }),
  );
};

describe('looking through a folder and the ZIP files in it', () => {
  it('finds films in folders, in a ZIP and in a ZIP inside it, and nothing else', async () => {
    const from = newFolder();
    const inner = readFileSync(zip(join(newFolder(), 'in.zip'), { 'Wide/plank.mov': 'three' }));
    zip(join(from, 'a', 'pack.zip'), {
      '/': '',
      'Pack/': '',
      'Pack/push-up.mp4': 'two',
      'Pack/more.zip': inner,
      'Pack/read me.txt': 'no film',
      '__MACOSX/Pack/._push-up.mp4': 'no film',
    });
    writeFileSync(join(from, 'squat.MP4'), 'one');
    writeFileSync(join(from, '._squat.mp4'), 'no film');
    symlinkSync('/etc', join(from, 'linked'));
    symlinkSync('/etc/hostname', join(from, 'linked.mp4'));
    expect((await saved(from)).sort()).toEqual([
      ['a/pack.zip/Pack/more.zip/Wide/plank.mov', 'three'],
      ['a/pack.zip/Pack/push-up.mp4', 'two'],
      ['squat.MP4', 'one'],
    ]);
  });

  it('a name in a ZIP never decides where a file goes and never becomes a command', async () => {
    const from = newFolder();
    const hit = join(from, 'hit');
    const names = [
      '/etc/a.mp4',
      'a\\..\\b.mp4',
      `it's; $(touch ${hit}) \`touch ${hit}\`.mp4`,
      '-x.mp4',
      'signs [1] {2} *.mp4',
      '"; rm -rf x.mp4',
    ];
    const all = Object.fromEntries(names.map((name, i) => [name, `film ${i}`]));
    zip(join(from, 'pack.zip'), { ...all, '../../out.mp4': 'climbs' });
    expect(await saved(from)).toEqual(
      names.map((name, i) => [`pack.zip/${name.replace(/\\/g, '/')}`, `film ${i}`]),
    );
    expect(existsSync(hit)).toBe(false);
    expect(readdirSync(from)).toEqual(['pack.zip']);
  });

  it('every place lies in the folder that was given', () => {
    for (const label of [
      '../../x.mp4',
      '/etc/x.mp4',
      'a/../../../b/x.mp4',
      '..\\..\\x.mp4',
      '...',
    ]) {
      expect(placeFor('/work', 7, label, '../../name')).toMatch(
        /^\/work\/7\/([a-z0-9 _-]+\/)*name\.mp4$/i,
      );
    }
    expect(placeFor('/work', 7, 'Pack/No-Logo/x.mp4', 'push-up')).toBe(
      '/work/7/Pack/No-Logo/push-up.mp4',
    );
  });

  it('stops at a file that is too large, at too many files and at a broken ZIP, and leaves nothing', async () => {
    const from = newFolder();
    zip(join(from, 'pack.zip'), { 'a.mp4': 'x'.repeat(5000), 'b.mp4': 'b' });
    await expect(saved(from, { ...LIMITS, film: 4999 })).rejects.toThrow(
      'a file is larger than the limit',
    );
    await expect(saved(from, { ...LIMITS, files: 2 })).rejects.toThrow(
      'there are more files than the limit',
    );
    const to = join(newFolder(), 'a.mp4');
    const [film] = await filmsIn(from, newFolder(), { ...LIMITS, film: 4999 });
    await expect(film.save(to)).rejects.toThrow();
    expect(existsSync(to)).toBe(false);
    writeFileSync(join(from, 'pack.zip'), readFileSync(join(from, 'pack.zip')).subarray(0, 3000));
    await expect(saved(from)).rejects.toThrow('this is not a whole ZIP');
  });
});

withFilms('making the clips', () => {
  it('makes one clip for each exercise and says what is missing', async () => {
    const [from, to, said] = [newFolder(), join(newFolder(), 'ready'), [] as string[]];
    film(
      join(from, "it's; $(touch hit)", 'Push-Up 1080p.mp4'),
      [...SOUND, '-metadata', 'title=bought by A'],
      '1920x1080',
    );
    film(join(from, 'barbell-squat.mp4'), ['-r', '60'], '3840x2160', 2);
    await prepare(from, to, only('push-003, legs-001, core-001'), (line) => said.push(line));
    expect(readdirSync(to).sort()).toEqual(['.check', 'legs-001.mp4', 'push-003.mp4']);
    expect(said).toEqual(['Clips found: 2. Made: 2.']);
    expect(report(to)).toMatchObject({ found: 2, named: true, leftOut: {}, close: [] });
    expect(report(to).films).toEqual({ 'push-003': 'push-up', 'legs-001': 'barbell-squat' });
    for (const [id, seconds] of [
      ['push-003', 4],
      ['legs-001', 2],
    ] as const) {
      const clip = join(to, `${id}.mp4`);
      expect(await look(clip)).toMatchObject({ faults: [] });
      expect(await videoOf(clip)).toMatchObject({
        width: 1280,
        height: 720,
        sound: false,
        codec: 'h264',
      });
      expect((await videoOf(clip)).seconds).toBeCloseTo(seconds, 1);
      expect(readFileSync(clip).includes('bought by A')).toBe(false);
    }
  });

  it('a film gives the same clip each time, on one core and on several, also a busy one that reaches the limit', async () => {
    const from = newFolder();
    film(join(from, 'push-up.mp4'), ['-vf', 'noise=alls=20:allf=t'], '1920x1080', 2);
    const pid = `${process.pid}`;
    const cores = (...which: string[]) =>
      execFileSync('taskset', ['-cp', ...which, pid]).toString();
    const all = cores().split(': ')[1].trim();
    const sums: string[] = [];
    try {
      for (const some of [all, all.split(/[-,]/)[0]]) {
        cores(some);
        const to = join(newFolder(), 'ready');
        await prepare(from, to, only('push-003'), quiet);
        sums.push(sumOf(join(to, 'push-003.mp4')));
      }
    } finally {
      cores(all);
    }
    expect(sums[1]).toBe(sums[0]);
  });

  it('takes the wide 1920x1080 file without a logo out of several', async () => {
    const [from, to] = [newFolder(), join(newFolder(), 'ready')];
    film(join(from, 'With Logo', 'push-up.mp4'), [], '1920x1080', 2);
    film(join(from, 'Upright', 'push-up.mp4'), [], '1080x1920', 3);
    film(join(from, 'Square', 'push-up.mp4'), [], '1080x1080', 4);
    film(join(from, '4K', 'push-up.mp4'), [], '3840x2160', 5);
    film(join(from, 'No-Logo', 'push-up.mp4'), [], '1920x1080', 6);
    writeFileSync(join(from, 'push-up.mp4'), 'no film at all');
    await prepare(from, to, only('push-003'), quiet);
    expect((await videoOf(join(to, 'push-003.mp4'))).seconds).toBeCloseTo(6, 1);
  });

  it('one film may serve several exercises, a broken one is named and the others go on', async () => {
    const [from, to, said] = [newFolder(), join(newFolder(), 'ready'), [] as string[]];
    const [one, other] = Object.keys(first.same).filter(
      (id) => first.same[id] === 'seated-leg-curl',
    );
    zip(join(from, 'pack.zip'), {
      'Seated Leg Curl.mp4': readFileSync(film(join(newFolder(), 'x.mp4'), [], '1920x1080', 2)),
      'Bodyweight squat.mp4': 'no film at all',
    });
    await prepare(from, to, only([one, other, 'bw-065'].join(',')), (line) => said.push(line));
    expect(
      readdirSync(to)
        .filter((file) => file.endsWith('.mp4'))
        .sort(),
    ).toEqual([`${one}.mp4`, `${other}.mp4`].sort());
    expect(said).toEqual([
      'Clips found: 3. Made: 2.',
      '  bw-065  Bodyweight Squat  left out: ffprobe cannot read it',
    ]);
    expect(report(to).leftOut).toEqual({ 'bw-065': 'ffprobe cannot read it' });
  });

  it('a film that is cut off is refused by name, wherever it was cut', async () => {
    const [from, to, said] = [newFolder(), join(newFolder(), 'ready'), [] as string[]];
    const whole = readFileSync(film(join(newFolder(), 'x.mp4'), ['-g', '10']));
    const cuts = { 'push-up': 0.95, 'barbell-squat': 0.6, 'pull-ups': 0.2, 'front-plank': 1 };
    for (const [name, part] of Object.entries(cuts))
      writeFileSync(join(from, `${name}.mp4`), whole.subarray(0, Math.floor(whole.length * part)));
    const which = only('push-003,legs-001,pull-001,core-001');
    await prepare(from, to, which, (line) => said.push(line));
    expect(readdirSync(to)).toEqual(['.check', 'core-001.mp4']);
    expect(said[0]).toBe('Clips found: 4. Made: 1.');
    for (const name of ['push-003  Push Up', 'legs-001  Back Squat', 'pull-001  Pull Up'])
      expect(said).toContain(
        `  ${name}  left out: its film is broken or cut off, load it down from the seller once more`,
      );
  });

  it('two different films that fit one exercise: neither is made, both are named', async () => {
    const [from, to, said] = [newFolder(), join(newFolder(), 'ready'), [] as string[]];
    film(join(from, 'Bodyweight', 'push-up.mp4'));
    film(join(from, 'Kettlebell', 'push-up.mp4'));
    film(join(from, 'front-plank.mp4'));
    await prepare(from, to, only('push-003,core-001'), (line) => said.push(line));
    expect(readdirSync(to)).toEqual(['.check', 'core-001.mp4']);
    expect(said[1]).toBe(
      '  push-003  Push Up  left out: two different films fit it, neither is taken: Bodyweight push-up | Kettlebell push-up',
    );
  });

  it('keeps the shape as it is seen, also with stretched points and odd sides', async () => {
    const [from, to] = [newFolder(), join(newFolder(), 'ready')];
    film(join(from, 'push-up.mp4'), ['-vf', 'setsar=4/3'], '1440x1080');
    film(join(from, 'front-plank.mp4'), ['-pix_fmt', 'yuv444p'], '1001x563');
    await prepare(from, to, only('push-003,core-001'), quiet);
    expect(await videoOf(join(to, 'push-003.mp4'))).toMatchObject({ width: 1280, height: 720 });
    const odd = await videoOf(join(to, 'core-001.mp4'));
    expect((odd.width % 2) + (odd.height % 2)).toBe(0);
    expect(odd.width / odd.height).toBeCloseTo(1001 / 563, 1);
    expect(await look(join(to, 'core-001.mp4'))).toMatchObject({ faults: [] });
  });

  it('a long busy film is kept whole and still under 4 MB', async () => {
    const [from, to] = [newFolder(), join(newFolder(), 'ready')];
    const busy = ['-vf', 'noise=alls=60:allf=t', '-b:v', '12M'];
    film(join(from, 'push-up.mp4'), busy, '1280x720', 30);
    await prepare(from, to, only('push-003'), quiet);
    const clip = join(to, 'push-003.mp4');
    expect(statSync(clip).size).toBeLessThan(4 * 1024 * 1024);
    expect((await videoOf(clip)).seconds).toBeCloseTo(30, 1);
  });

  it('a playlist that is only named .mp4 opens no other file', async () => {
    const [from, to] = [newFolder(), join(newFolder(), 'ready')];
    const real = film(join(newFolder(), 'private.mp4'));
    writeFileSync(join(from, 'push-up.mp4'), `#EXTM3U\n#EXTINF:4,\n${real}\n#EXT-X-ENDLIST\n`);
    writeFileSync(join(from, 'barbell-squat.mp4'), `ffconcat version 1.0\nfile '${real}'\n`);
    await prepare(from, to, only('push-003,legs-001'), quiet);
    expect(readdirSync(to)).toEqual(['.check']);
  });
});

it('stops when no file fits, and when the folder for the clips is not empty', async () => {
  const from = newFolder();
  writeFileSync(join(from, 'juggling.mp4'), 'x');
  await expect(prepare(from, join(newFolder(), 'ready'), only('house'), quiet)).rejects.toThrow(
    'no film fits a name',
  );
  await expect(prepare(from, from, only('house'), quiet)).rejects.toThrow('is not empty');
});
