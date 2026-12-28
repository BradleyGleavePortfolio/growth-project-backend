/**
 * scripts/clips/prepare.ts (CLIP-TOOLS-BE): makes the clips of the app out of the bought films.
 *
 *   npx ts-node scripts/clips/prepare.ts <from> <to> --only house|same|all|<ids>
 *
 * It looks through <from> and the ZIP files in it, finds the film of each exercise by its name and writes
 * <to>/<id>.mp4: at most 1280 wide and 30 pictures a second, no sound, no notes inside, ready to play
 * while it loads. The whole film is kept, nothing is cut or colored. <to> must be empty.
 */
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { videoOf } from './check';
import { match, oneFilm, ours } from './clip-map';
import { asked, twoFilms } from './fetch';
import { type Film, filmsIn } from './films';
import { FROM_DISK, main, reason, report, run, say, Stop } from './run';

/** The most a clip may weigh, in kilobits, so that a long film still passes the check (4 MB). */
const WEIGHT = 3.6 * 8 * 1024;
/** At most 1280 wide, both sides even, and the shape as it is seen, also when its points are not square. */
const SIZE = "scale='round(min(1280,iw*sar)/2)*2':'round(ow/dar/2)*2',setsar=1";

async function convert(from: string, to: string): Promise<void> {
  const { seconds } = await videoOf(from);
  const rate = Math.min(1400, Math.floor(WEIGHT / Math.max(seconds, 1)));
  const work = run('ffmpeg', [
    // -xerror: a film that is cut off or broken stops here, it is not made as far as it goes.
    ...['-nostdin', '-y', '-xerror', ...FROM_DISK, '-i', resolve(from)],
    ...['-map', '0:v:0', '-an', '-map_metadata', '-1', '-map_chapters', '-1'],
    // Not -fpsmax: it adds pictures at the end, and a loop would stop there for a moment.
    ...['-vf', `fps='min(30,source_fps)',${SIZE}`],
    ...['-c:v', 'libx264', '-profile:v', 'main', '-pix_fmt', 'yuv420p', '-crf', '25'],
    // One thread: with more, a film that reaches the limit gives other bytes each time, and upload.ts goes by them.
    ...['-threads', '1', '-maxrate', `${rate}k`, '-bufsize', `${rate * 2}k`],
    ...['-fflags', '+bitexact', '-flags:v', '+bitexact', '-movflags', '+faststart', '-f', 'mp4'],
    resolve(to),
  ]);
  const cutOff = new Stop('its film is broken or cut off, load it down from the seller once more');
  await work.catch(() => {
    throw cutOff;
  });
  if ((await videoOf(to)).seconds < seconds - 0.5) throw cutOff;
}

/** Of several files of one film: rather one without a logo, then a wide one, then nearest to 1920x1080. */
async function best(films: Film[], work: string): Promise<string> {
  const rated: { path: string; rate: number }[] = [];
  let why: unknown;
  for (const [i, film] of films.entries()) {
    const path = join(work, `${i}.mp4`);
    const logo = /logo/i.test(film.label.replace(/(no|without)[ _-]*logo|logo[ _-]*free/gi, ''));
    try {
      await film.save(path);
      const { width, height } = await videoOf(path);
      const shape = width > height ? 0 : width === height ? 1 : 2;
      rated.push({ path, rate: (logo ? 1e6 : 0) + shape * 1e5 + Math.abs(width - 1920) });
    } catch (err) {
      why = err;
    }
  }
  if (rated.length === 0) throw why;
  return rated.sort((a, b) => a.rate - b.rate)[0].path;
}

export async function prepare(
  from: string,
  to: string,
  args: string[],
  print = say,
): Promise<void> {
  if (existsSync(to) && readdirSync(to).length > 0)
    throw new Stop('the folder for the clips is not empty');
  mkdirSync(to, { recursive: true });
  const { seller, rows, named } = asked(args);
  const work = mkdtempSync(join(tmpdir(), 'clips-'));
  const leftOut: Record<string, string> = {};
  try {
    const { hits } = match(await filmsIn(from, join(work, 'opened')), rows, seller);
    const queue = [...hits];
    const lane = async (own: string) => {
      for (let next = queue.shift(); next; next = queue.shift()) {
        const [film, { files }] = next;
        // One film may serve several exercises.
        const mine = rows.filter((row) => row.film === film);
        try {
          const labels = files.map((file) => file.label);
          if (!oneFilm(labels)) throw new Stop(twoFilms(labels));
          await convert(await best(files, own), join(own, 'made.mp4'));
          for (const { id } of mine) copyFileSync(join(own, 'made.mp4'), join(to, `${id}.mp4`));
        } catch (err) {
          for (const { id } of mine) leftOut[id] = reason(err);
        }
      }
    };
    await Promise.all([lane(join(work, 'one')), lane(join(work, 'two'))]);

    const found = rows.filter((row) => hits.has(row.film));
    const films = Object.fromEntries(found.map((row) => [row.id, row.film]));
    const close = found.filter((row) => row.close).map((row) => row.id);
    report(to, { found: found.length, named, films, leftOut, close });
    print(`Clips found: ${found.length}. Made: ${found.length - Object.keys(leftOut).length}.`);
    for (const [id, why] of Object.entries(leftOut)) print(`  ${ours(id)}  left out: ${why}`);
    if (found.length === 0) throw new Stop('no film fits a name of the list');
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}

if (require.main === module) {
  void main(async ([from, to, ...args]) => {
    if (!from || !to) throw new Stop('give the folder of the films and an empty one for the clips');
    await prepare(resolve(from), resolve(to), args);
  });
}
