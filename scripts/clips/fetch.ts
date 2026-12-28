/**
 * scripts/clips/fetch.ts (CLIP-TOOLS-BE): brings the bought films a run needs into a folder.
 *
 *   npx ts-node scripts/clips/fetch.ts <to> --only house [--look]
 *
 * They come from the private share links in CLIPS_SOURCE_LINKS, one a line, or, when that is empty, from
 * the folder "_in" of the private bucket. One link at a time: only the films that are asked for are kept
 * and the rest is deleted before the next one. With --look everything is deleted again at the end: it says
 * what a load would find, and asks for the key, the address and the folder too. A link is never printed,
 * and neither is what a server says about it.
 */
import { rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import { sumOf } from './check';
import {
  type Hit,
  match,
  oneFilm,
  ours,
  type Row,
  SELLERS,
  type SellerList,
  type Wanted,
  wanted,
} from './clip-map';
import { type Film, filmsIn, isFilm, isZip, LIMITS, NOT_WHOLE, placeFor, write } from './films';
import { main, reason, say, Stop } from './run';
import { BUCKET, type Bucket, openBucket, TAKEN_OUT } from './storage';

/** What the words behind a command ask for: `--only` and `--look`. */
export function asked(args: readonly string[]) {
  const only = args.includes('--only') ? (args[args.indexOf('--only') + 1] ?? '') : 'house';
  return { seller: SELLERS.first, look: args.includes('--look'), ...wanted(SELLERS.first, only) };
}
type Ask = { seller: SellerList; look: boolean } & Wanted;

/** The address that answers with the file itself: a Dropbox share link shows a page unless it has dl=1. */
export function directLink(line: string): string {
  if (!URL.canParse(line)) throw new Stop('it is not a link');
  const link = new URL(line);
  if (link.protocol !== 'https:') throw new Stop('it does not begin with https');
  if (/(^|\.)dropbox\.com$/.test(link.hostname)) link.searchParams.set('dl', '1');
  return link.toString();
}

async function download(link: string, to: string, most: number): Promise<void> {
  const answer = await fetch(link, { signal: AbortSignal.timeout(60 * 60_000) });
  if (!answer.ok || !answer.body) throw new Stop(`the answer was ${answer.status}`);
  if ((answer.headers.get('content-type') ?? '').includes('text/html')) {
    throw new Stop('it opens a page and not a file');
  }
  await write(Readable.from(answer.body), to, most);
}

/** A name for the public log: letters, digits, "-" and "_" only, and none that holds an "@". */
const shown = (name: string) =>
  name.includes('@') ? '(not shown)' : name.replace(/[^a-z0-9_-]+/gi, ' ').slice(0, 80);
const nameIn = (label: string) => shown((label.split('/').pop() ?? '').replace(/\.\w+$/, ''));

/** Names two different films that fit one exercise, with the folder each lies in. */
export const twoFilms = (labels: string[]): string =>
  `two different films fit it, neither is taken: ${labels
    .map((label) =>
      shown(
        label
          .replace(/\.\w+$/, '')
          .split('/')
          .slice(-2)
          .join(' '),
      ),
    )
    .join(' | ')}`;

export async function fetchFilms(
  to: string,
  ask: Ask,
  print = say,
  limits = LIMITS,
): Promise<void> {
  const links = (process.env.CLIPS_SOURCE_LINKS ?? '').split(/\s+/).filter(Boolean);
  // A look tells all it can in one run: what the storage lacks stops it only after the films were named.
  let closed: unknown;
  const bucket = await openBucket().catch((err: unknown): Bucket | null => {
    if (!ask.look || links.length === 0) throw err;
    closed = err;
    return null;
  });

  type Kept = { label: string; place: string; sum: string };
  const got = new Map<string, Hit<Kept>>();
  const strange: string[] = [];
  let [files, places, bytes, shut] = [0, 0, 0, 0];
  const drop = (some: Kept[]) => some.forEach(({ place }) => rmSync(place, { force: true }));
  const take = async (films: Film[]) => {
    const { hits, strange: others } = match(films, ask.rows, ask.seller);
    files += films.length;
    strange.push(...others.map((film) => nameIn(film.label)));
    for (const [name, { rank, files: some }] of hits) {
      const old = got.get(name);
      if (old && old.rank < rank) continue;
      if (old && old.rank > rank) drop(old.files);
      const kept = old?.rank === rank ? old.files : [];
      got.set(name, { rank, files: kept });
      for (const film of some) {
        const place = placeFor(to, (places += 1), film.label, name);
        try {
          await film.save(place).catch(() => film.save(place));
        } catch {
          continue;
        }
        bytes += statSync(place).size;
        if (bytes > limits.all) throw new Stop('the films together pass the limit');
        const now = { label: film.label, place, sum: sumOf(place) };
        if (kept.some((other) => other.sum === now.sum)) drop([now]);
        else kept.push(now);
      }
    }
  };
  const work = join(to, '.work');
  const takeZip = async (link: string) => {
    try {
      await download(link, join(work, 'bought.zip'), limits.zip);
      const films = await filmsIn(work, join(work, '.opened'), limits, () => void (shut += 1));
      await take(films.map((film) => ({ ...film, label: film.label.replace('bought.zip/', '') })));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };

  for (const [i, line] of links.entries()) {
    try {
      await takeZip(directLink(line));
    } catch (err) {
      const why = reason(err);
      const cure = why === NOT_WHOLE ? ', make the share link of the folder again' : '';
      throw new Stop(`link ${i + 1} of ${links.length}: ${why}${cure}`);
    }
  }
  if (bucket && links.length === 0) {
    const { sign, filesIn } = bucket;
    const paths = (await filesIn('_in', true)).map((file) => `_in/${file.name}`);
    if (paths.length === 0) throw new Stop('there is no link and the folder _in is empty');
    const bring = async (path: string, place: string) =>
      download(await sign(path), place, limits.film);
    await take(
      paths.filter(isFilm).map((label) => ({ label, save: (place) => bring(label, place) })),
    );
    for (const path of paths.filter(isZip)) await takeZip(await sign(path));
  }

  /** Why the film of an exercise is not used although its name was found. */
  const faults = new Map<string, string>();
  for (const [name, { files: kept }] of got) {
    if (kept.length === 0) faults.set(name, 'its film could not be read, tried twice');
    if (oneFilm(kept.map((film) => film.label))) continue;
    faults.set(name, twoFilms(kept.map((film) => film.label)));
    drop(kept);
  }
  // A load tells of the clips that were taken out when it leaves them out: scripts/clips/upload.ts.
  const notes = bucket && ask.look && !ask.named ? await bucket.filesIn(TAKEN_OUT) : [];
  const takenOut = ask.rows.filter((row) => notes.some((note) => note.name === row.id));
  const rows = ask.rows.filter((row) => !takenOut.includes(row));
  const found = rows.filter((row) => got.has(row.film) && !faults.has(row.film));
  const missing = rows.filter((row) => !got.has(row.film));

  const list = (title: string, some: string[]) => {
    print(`${title}: ${some.length}.`);
    if (ask.look || ask.named) some.forEach((line) => print(`  ${line}`));
  };
  const line = ({ id, film }: Row) => {
    const { rank = 0, files: kept = [] } = got.get(film) ?? {};
    const file = rank > 0 && kept[0] ? `  (the file is called ${nameIn(kept[0].label)})` : '';
    return `${ours(id)}  =  ${film}${file}`;
  };
  const every = ask.rows.length + ask.waiting.length + ask.none.length;
  print(`Films in the source: ${files}. Exercises asked for: ${every}.`);
  list('With a film', found.map(line));
  list('Without a film in the source', missing.map(line));
  const bad = rows.filter((row) => faults.has(row.film));
  if (bad.length > 0) print(`With a film that cannot be used: ${bad.length}.`);
  for (const { id, film } of bad) print(`  ${ours(id)}  ${faults.get(film)}`);
  if (takenOut.length > 0)
    list('Taken out before, they stay out until ids names them', takenOut.map(line));
  list('Close ones that wait for a yes', ask.waiting.map(line));
  list('Exercises the list has no film for', ask.none.map(ours));
  if (!ask.look) {
    if (found.length === 0) throw new Stop('there is no film to load for these exercises');
    return;
  }
  drop([...got.values()].flatMap((hit) => hit.files));
  list('Films that fit no name of the list', strange.sort().slice(0, 1000));
  if (shut > 0) print(`ZIP files not opened: ${shut}.`);
  if (closed) throw closed;
  print(`The folder ${BUCKET} is there and private, and the key opens it.`);
}

if (require.main === module) {
  void main(async ([to, ...args]) => {
    if (!to) throw new Stop('give the folder the films go into');
    await fetchFilms(resolve(to), asked(args));
  });
}
