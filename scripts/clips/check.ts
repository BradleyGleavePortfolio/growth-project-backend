/**
 * scripts/clips/check.ts (CLIP-TOOLS-BE): says which clips of a folder may go into the app.
 *
 *   npx ts-node scripts/clips/check.ts <folder>
 *
 * It looks into each <id>.mp4: does it play on an iPhone, its shape, length and size, and no sound. A bad
 * one is named and left out, the others go on. For a person it makes picture sheets in <folder>/.check:
 * three stills of each clip with our name and the film's under them. No clip is changed.
 */
import { createHash } from 'node:crypto';
import { closeSync, mkdtempSync, openSync, readdirSync, readFileSync, readSync } from 'node:fs';
import { rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { clipNames } from '../exercise-clip-names';
import { OUR_NAMES, ours } from './clip-map';
import { FROM_DISK, main, type Report, report, run, say, Stop } from './run';

type Track = Partial<Record<'codec_type' | 'codec_name' | 'pix_fmt' | 'duration', string>> &
  Partial<Record<'width' | 'height', number>>;

/** What ffprobe says of a film. */
export async function videoOf(file: string) {
  const entries = 'format=duration:stream=codec_type,codec_name,pix_fmt,width,height,duration';
  const args = [...FROM_DISK, '-show_entries', entries, '-of', 'json', resolve(file)];
  const { streams = [], format = {} } = JSON.parse(
    (await run('ffprobe', args)).toString('utf8'),
  ) as {
    streams?: Track[];
    format?: { duration?: string };
  };
  const video = streams.find((track) => track.codec_type === 'video');
  if (!video) throw new Stop('there is no picture in it');
  const { codec_name: codec, pix_fmt: colors, width = 0, height = 0 } = video;
  const sound = streams.some((track) => track.codec_type === 'audio');
  const seconds = Number(video.duration ?? format.duration ?? 0);
  return { codec, colors, width, height, sound, seconds };
}

/** True when the index of the film stands before its pictures, so that it plays while it loads. */
function indexFirst(file: string): boolean {
  const open = openSync(file, 'r');
  const head = Buffer.alloc(16);
  try {
    for (let at = 0; readSync(open, head, 0, 16, at) >= 8; ) {
      const kind = head.toString('latin1', 4, 8);
      if (kind === 'moov' || kind === 'mdat') return kind === 'moov';
      const size = head.readUInt32BE(0);
      const step = size === 1 ? Number(head.readBigUInt64BE(8)) : size;
      if (step < 8) return false;
      at += step;
    }
    return false;
  } finally {
    closeSync(open);
  }
}

/** Does the last picture look like the first? Every picture is read for it, so a broken film fails here. */
async function endMeetsStart(file: string): Promise<boolean> {
  const small = ['-map', '0:v:0', '-vf', 'scale=32:18,format=gray', '-f', 'rawvideo', '-'];
  const args = ['-nostdin', '-xerror', ...FROM_DISK, '-i', resolve(file), ...small];
  const shots = await run('ffmpeg', args);
  const one = 32 * 18;
  if (shots.length < 2 * one) throw new Stop('it has no moving picture');
  const [first, last] = [shots.subarray(0, one), shots.subarray(-one)];
  return first.reduce((far, dot, i) => far + Math.abs(dot - last[i]), 0) / one <= 12;
}

/** Why this clip may not go into the app; `jumps` when its end does not meet its start. */
export async function look(file: string): Promise<{ faults: string[]; jumps: boolean }> {
  const { size } = statSync(file);
  if (size === 0) return { faults: ['it is empty'], jumps: false };
  try {
    const { codec, colors, width, height, sound, seconds } = await videoOf(file);
    const rules: [boolean, string][] = [
      [size >= 20 * 1024, `too small, ${size} bytes`],
      [size <= 4 * 2 ** 20, `too large, ${(size / 2 ** 20).toFixed(1)} MB`],
      [codec === 'h264', `saved as ${codec}, not h264`],
      [colors === 'yuv420p', `colors saved as ${colors}, not yuv420p`],
      [!sound, 'it has sound'],
      [indexFirst(file), 'its index is at the end'],
      [width >= height, 'it is upright'],
      [width >= 720 && width <= 1280, `${width} wide, not 720 to 1280`],
      [seconds >= 1.5 && seconds <= 35, `${seconds.toFixed(1)} s long, not 1.5 to 35`],
    ];
    const faults = rules.filter(([kept]) => !kept).map(([, fault]) => fault);
    return { faults, jumps: faults.length === 0 && !(await endMeetsStart(file)) };
  } catch (err) {
    if (err instanceof Stop) return { faults: [err.message], jumps: false };
    throw err;
  }
}

/** What stands under a clip on its sheet: our name, and the film's, so that both can be compared. */
export function caption(id: string, { films, close }: Pick<Report, 'films' | 'close'>): string {
  const mark = close.includes(id) ? 'CLOSE, not the same: ' : 'film: ';
  return films[id] ? `${ours(id)}\n${mark}${films[id]}` : ours(id);
}

const SHEET = 24;
const two = (n: number) => String(n).padStart(2, '0');

/** One JPG for every 24 clips: start, middle and three quarters of each, with our name and the film's under them. */
async function sheets(folder: string, ids: string[], about: Report): Promise<void> {
  const work = mkdtempSync(join(tmpdir(), 'sheets-'));
  const still =
    'scale=240:136:force_original_aspect_ratio=decrease,pad=240:136:-1:-1:white,setsar=1';
  const words = 'textfile=name.txt:expansion=none:fontsize=20:line_spacing=6:x=10:y=h-52';
  const strip =
    [0, 1, 2].map((k) => `[${k}:v]${still}[s${k}];`).join('') +
    `[s0][s1][s2]hstack=3,pad=iw:ih+58:0:0:white,drawtext=${words}`;
  try {
    for (const [i, id] of ids.entries()) {
      const file = resolve(folder, `${id}.mp4`);
      const { seconds } = await videoOf(file);
      writeFileSync(join(work, 'name.txt'), caption(id, about));
      const stills = [0, 1 / 2, 3 / 4].flatMap((part) => [
        ...[...FROM_DISK, '-ss', (seconds * part).toFixed(2), '-i', file],
      ]);
      const one = ['-frames:v', '1', join(work, `${two(i % SHEET)}.png`)];
      await run('ffmpeg', ['-nostdin', '-y', ...stills, '-filter_complex', strip, ...one], work);
      if (i % SHEET < SHEET - 1 && i < ids.length - 1) continue;
      const rows = Math.ceil(((i % SHEET) + 1) / 2);
      const grid = ['-vf', `tile=2x${rows}:padding=8:margin=8:color=white`, '-frames:v', '1'];
      const jpg = resolve(folder, '.check', `sheet-${two(Math.ceil((i + 1) / SHEET))}.jpg`);
      await run('ffmpeg', ['-v', 'error', '-y', '-i', '%02d.png', ...grid, '-q:v', '3', jpg], work);
      for (const old of readdirSync(work)) rmSync(join(work, old));
    }
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

export const sumOf = (file: string) => createHash('md5').update(readFileSync(file)).digest('hex');

export async function check(folder: string, print = say): Promise<void> {
  clipNames(folder, print);
  const { found, leftOut } = report(folder);
  const jumping: string[] = [];
  const good: Record<string, string> = {};
  for (const id of [...OUR_NAMES.keys()].filter((each) =>
    readdirSync(folder).includes(`${each}.mp4`),
  )) {
    const file = join(folder, `${id}.mp4`);
    const { faults, jumps } = await look(file);
    if (faults.length > 0) leftOut[id] = faults.join(', ');
    else good[id] = sumOf(file);
    if (faults.length > 0) print(`  ${ours(id)}  left out: ${leftOut[id]}`);
    if (jumps) jumping.push(id);
  }
  const [passed, failed] = [Object.keys(good), Object.keys(leftOut).length];
  const change = { found: found || passed.length + failed, leftOut, good, jumps: jumping };
  await sheets(folder, passed, report(folder, change));
  print(`Clips that passed: ${passed.length}. Left out: ${failed}.`);
}

if (require.main === module) {
  void main(async ([folder]) => {
    if (!folder) throw new Stop('give the folder of the clips');
    await check(resolve(folder));
  });
}
