/**
 * scripts/clips/fetch.ts (CLIP-TOOLS-BE): brings the bought films a run needs into a folder.
 *
 *   npx ts-node scripts/clips/fetch.ts <to> --seller first --only house [--look]
 *
 * They come from the private share links in CLIPS_SOURCE_LINKS, one a line, or, when that is empty, from
 * the folder "_in" of the private bucket. One link at a time: only the films that are asked for are kept
 * and the rest is deleted before the next one. With --look nothing is kept: it says which names were found
 * and which were not. A link is never printed, and neither is what a server says about it.
 */
import { rmSync, statSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { Readable } from 'node:stream';
import {
  match,
  OUR_NAMES,
  type Row,
  SELLERS,
  type SellerList,
  type Wanted,
  wanted,
} from './clip-map';
import { type Film, filmsIn, isFilm, isZip, LIMITS, placeFor, write } from './films';
import { main, say, Stop } from './run';
import { openBucket } from './storage';

/** What the words behind a command ask for: `--seller`, `--only` and `--look`. */
export function asked(args: readonly string[]) {
  const option = (name: string, other: string) =>
    args.includes(name) ? (args[args.indexOf(name) + 1] ?? '') : other;
  const seller = SELLERS[option('--seller', 'first')];
  if (!seller) throw new Stop('the seller must be first or second');
  return { seller, look: args.includes('--look'), ...wanted(seller, option('--only', 'house')) };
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
const shown = (label: string) => {
  const name = (label.split('/').pop() ?? '').replace(/\.\w+$/, '');
  return name.includes('@') ? '(not shown)' : name.replace(/[^a-z0-9_-]+/gi, ' ').slice(0, 80);
};

export async function fetchFilms(
  to: string,
  ask: Ask,
  print = say,
  limits = LIMITS,
): Promise<void> {
  const found = new Set<string>();
  const strange: string[] = [];
  let [files, places, bytes, broken] = [0, 0, 0, 0];
  const take = async (films: Film[]) => {
    const { hits, strange: others } = match(films, ask.rows, ask.seller);
    files += films.length;
    strange.push(...others.map((film) => shown(film.label)));
    for (const [name, some] of hits) {
      if (ask.look) found.add(name);
      for (const film of ask.look ? [] : some) {
        const place = placeFor(to, (places += 1), film.label, name);
        try {
          await film.save(place).catch(() => film.save(place));
        } catch {
          broken += 1;
          continue;
        }
        found.add(name);
        bytes += statSync(place).size;
        if (bytes > limits.all) throw new Stop('the films together pass the limit');
      }
    }
  };
  const work = join(to, '.work');
  const takeZip = async (link: string) => {
    try {
      await download(link, join(work, 'bought.zip'), limits.zip);
      await take(await filmsIn(work, join(work, '.opened'), limits));
    } finally {
      rmSync(work, { recursive: true, force: true });
    }
  };

  const links = (process.env.CLIPS_SOURCE_LINKS ?? '').split(/\s+/).filter(Boolean);
  for (const [i, line] of links.entries()) {
    try {
      await takeZip(directLink(line));
    } catch (err) {
      if (!(err instanceof Stop)) throw err;
      throw new Stop(`link ${i + 1} of ${links.length}: ${err.message}`);
    }
  }
  if (links.length === 0) {
    const { sign, filesIn } = openBucket();
    const paths = (await filesIn('_in', true)).map((file) => `_in/${file.name}`);
    if (paths.length === 0) throw new Stop('there is no link and the folder _in is empty');
    const bring = async (path: string, place: string) =>
      download(await sign(path), place, limits.film);
    await take(
      paths.filter(isFilm).map((label) => ({ label, save: (place) => bring(label, place) })),
    );
    for (const path of paths.filter(isZip)) await takeZip(await sign(path));
  }

  const missing = ask.rows.filter((row) => !found.has(row.film));
  print(`Films in the source: ${files}. Exercises asked for: ${ask.rows.length}.`);
  print(`Clips found: ${ask.rows.length - missing.length}. Not found: ${missing.length}.`);
  if (broken > 0) print(`Films that could not be read, tried twice: ${broken}.`);
  if (!ask.look) return;
  const line = ({ id, film }: Row) => print(`  ${id}  ${OUR_NAMES.get(id)}  (${film})`);
  missing.forEach(line);
  print(`Close ones that wait for a yes: ${ask.waiting.length}.`);
  ask.waiting.forEach(line);
  print(`Exercises the list has no film for: ${ask.none.length}.`);
  ask.none.forEach((id) => print(`  ${id}  ${OUR_NAMES.get(id)}`));
  print(`Films that fit no name of the list: ${strange.length}.`);
  strange
    .sort()
    .slice(0, 1000)
    .forEach((name) => print(`  ${name}`));
}

if (require.main === module) {
  void main(async ([to, ...args]) => {
    if (!to) throw new Stop('give the folder the films go into');
    await fetchFilms(resolve(to), asked(args));
  });
}
