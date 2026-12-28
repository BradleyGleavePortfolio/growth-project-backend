/**
 * The films in a folder and in the ZIP files that lie in it (CLIP-TOOLS-BE).
 *
 * A ZIP comes from outside, so its names never decide where a file is written: unzip only hands out the
 * bytes, and each film gets a numbered folder of its own with nothing but letters, digits, spaces, "_" and
 * "-" of its name. Links are not followed. The limits count what is really written.
 */
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createReadStream, createWriteStream, mkdirSync, readdirSync, rmSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { type Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { env, run, Stop } from './run';

const MB = 1024 * 1024;
export const LIMITS = { film: 500 * MB, zip: 12_000 * MB, all: 12_000 * MB, files: 20_000 };
export type Limits = typeof LIMITS;

export interface Film {
  /** The seller's own path of it. */
  label: string;
  save: (to: string) => Promise<unknown>;
}

export const isFilm = (label: string) => /\.(mp4|mov|m4v)$/i.test(label);
export const isZip = (label: string) => /\.zip$/i.test(label);
/** A computer's own files (.DS_Store, ._push-up.mp4, __MACOSX) and a path that climbs out ("..") are left. */
const isHidden = (label: string) =>
  label.split('/').some((part) => part.startsWith('.') || part === '__MACOSX');

/** Where film number `n` goes. The names of its folders are kept: one may say "logo" or "square". */
export function placeFor(folder: string, n: number, label: string, name: string): string {
  const clean = (part: string) =>
    part
      .replace(/[^a-z0-9 _-]+/gi, ' ')
      .trim()
      .slice(0, 80);
  const folders = label.split('/').slice(-5, -1).map(clean).filter(Boolean);
  return join(folder, String(n), ...folders, `${clean(name)}.mp4`);
}

/** Writes a stream to a file of at most `most` bytes. What was not written whole is taken away again. */
export async function write(from: Readable, to: string, most: number): Promise<void> {
  let bytes = 0;
  const count = new Transform({
    transform(part: Buffer, _encoding, next) {
      bytes += part.length;
      next(bytes > most ? new Stop('a file is larger than the limit') : null, part);
    },
  });
  mkdirSync(dirname(to), { recursive: true });
  try {
    await pipeline(from, count, createWriteStream(to));
  } catch (err) {
    rmSync(to, { force: true });
    throw err;
  }
}

/** Writes one file of a ZIP. unzip reads signs such as "[" in a name as a pattern: each is marked. */
async function unpack(zip: string, name: string, to: string, most: number): Promise<void> {
  const marked = name.replace(/[^a-z0-9/]/gi, '\\$&');
  const unzip = spawn('unzip', ['-p', zip, marked], { env, stdio: ['ignore', 'pipe', 'ignore'] });
  const end = once(unzip, 'close');
  await write(unzip.stdout, to, most);
  const [code] = (await end) as [number | null];
  if (code !== 0) {
    rmSync(to, { force: true });
    throw new Stop('a file in a ZIP cannot be read');
  }
}

const filesIn = (folder: string): string[] =>
  readdirSync(folder, { withFileTypes: true }).flatMap((item) => {
    const path = join(folder, item.name);
    return item.isDirectory() ? filesIn(path) : item.isFile() ? [path] : [];
  });

export const NOT_WHOLE = 'this is not a whole ZIP';

/** Every film in `folder`, also in a ZIP and in a ZIP inside that ZIP. `work` holds what is opened for it. */
export async function filmsIn(folder: string, work: string, limits = LIMITS, tooDeep = () => {}) {
  const films: Film[] = [];
  let seen = 0;
  const open = async (zip: string, label: string, depth: number): Promise<void> => {
    const list = await run('unzip', ['-Z1', zip], undefined, NOT_WHOLE);
    const names = list.toString('utf8').split('\n').filter(Boolean);
    for (const name of names)
      await add(`${label}/${name}`, depth, name, (to, most) => unpack(zip, name, to, most));
  };
  const add = async (
    label: string,
    depth: number,
    name: string,
    save: (to: string, most: number) => Promise<void>,
  ): Promise<void> => {
    seen += 1;
    if (seen > limits.files) throw new Stop('there are more files than the limit');
    if (isHidden(name)) return;
    // A ZIP made on Windows may part its folders with "\\".
    const plain = label.replace(/\\/g, '/');
    if (isFilm(name)) films.push({ label: plain, save: (to) => save(to, limits.film) });
    if (!isZip(name)) return;
    // Not opened: a ZIP in a ZIP in a ZIP.
    if (depth > 2) return tooDeep();
    const inner = join(work, `opened-${seen}.zip`);
    await save(inner, limits.zip);
    await open(inner, label, depth + 1);
  };
  for (const path of filesIn(folder)) {
    const label = relative(folder, path);
    await add(label, 1, label, (to, most) => write(createReadStream(path), to, most));
  }
  return films;
}
