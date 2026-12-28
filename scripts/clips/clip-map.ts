/**
 * Which bought film belongs to which exercise (CLIP-TOOLS-BE). See docs/exercise-clips.md.
 * Each seller has one list, in a file of its own. A close film shows a slightly different movement, and a
 * wrong movement is worse than none: it is used only once the owner's yes stands in `closeAllowed`.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXERCISE_LIST } from '../../src/exercise-library/exercise-list.data';
import { Stop } from './run';
import { FIRST } from './seller-first.data';

export interface SellerList {
  closeAllowed: readonly string[];
  same: Readonly<Record<string, string>>;
  close: Readonly<Record<string, string>>;
  /** The public title of a film, where it reads differently from its name. */
  titles: Readonly<Record<string, string>>;
}
/** One exercise and the seller's name of its film. */
export interface Row {
  id: string;
  film: string;
  close: boolean;
}

export const SELLERS: Readonly<Record<string, SellerList>> = { first: FIRST };
export const OUR_NAMES = new Map(EXERCISE_LIST.map((row) => [row.id, row.name]));
/** An exercise as every line of the log names it. */
export const ours = (id: string) => `${id}  ${OUR_NAMES.get(id) ?? ''}`.trim();

/** "push-003, pull-001" as ids. A word that is no id of our list stops the run; the public log names only ids. */
export function idsFrom(text: string): string[] {
  const ids = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  const strange = ids
    .filter((id) => !OUR_NAMES.has(id))
    .map((id) => (/^[a-z]+-\d{3}$/.test(id) ? id : 'a word that is no id'));
  if (ids.length === 0) throw new Stop('no ids were given');
  if (strange.length > 0) throw new Stop(`these are not in our list: ${strange.join(', ')}`);
  return ids;
}

/** The exercises of our house programs, read from the programs themselves. */
export function houseIds(): string[] {
  const seed = readFileSync(join(__dirname, '../../seed/clinic-programs.v1.json'), 'utf8');
  const used = new Set([...seed.matchAll(/"exercise_external_id":\s*"([^"]+)"/g)].map((m) => m[1]));
  const slug = (name: string) => name.toLowerCase().replace(/[^a-z0-9]+/g, '-');
  return EXERCISE_LIST.filter((row) => used.has(slug(row.name))).map((row) => row.id);
}

const rowsOf = (seller: SellerList): Row[] => [
  ...Object.entries(seller.same).map(([id, film]) => ({ id, film, close: false })),
  ...Object.entries(seller.close).map(([id, film]) => ({ id, film, close: true })),
];

/** What "house", "same", "all" or some ids ask for. */
export interface Wanted {
  rows: Row[];
  /** The close ones among it that wait for a yes. */
  waiting: Row[];
  /** The ids the seller has no film for. */
  none: string[];
  /** True when the ids were written out: only then an older clip is replaced or a taken out one comes back. */
  named: boolean;
}
export function wanted(seller: SellerList, which: string): Wanted {
  const every = which === 'same' || which === 'all';
  const named = !every && which !== 'house';
  const ids = new Set(every ? OUR_NAMES.keys() : named ? idsFrom(which) : houseIds());
  const asked = rowsOf(seller).filter((row) => ids.has(row.id));
  const may = ({ id, close }: Row) =>
    !close || (which !== 'same' && seller.closeAllowed.includes(id));
  const none = [...ids].filter((id) => !asked.some((row) => row.id === id));
  return { rows: asked.filter(may), waiting: asked.filter((row) => !may(row)), none, named };
}

/** What a file may carry behind the name of its film: a number, a size or a version. */
const SAVED_AS = /(?:(?:version|v)?\d+(?:x\d+|p|k|fps)?|fhd|uhd|hd)$/;
/** Words that only tell the shape, the size or the logo of a film. */
const SHAPE =
  /^(\d+x\d+|\d+p|\d+k|\d+fps|x|720|1080|1280|1920|2160|3840|f?hd|uhd|wide|horizontal|landscape|upright|vertical|portrait|square|with|without|no|logo|logofree|mp4|mov|zip)$/;
const fileOf = (label: string) => label.split('/').pop() ?? '';
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/\.(mp4|mov|m4v)$/, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** Are these files one film in several shapes, by their paths? The numbered folder of `placeFor` tells nothing. */
export const oneFilm = (labels: string[]): boolean =>
  new Set(
    labels.map((label) =>
      wordsOf(label.replace(/^\d+\//, ''))
        .filter((word) => !SHAPE.test(word))
        .join(' '),
    ),
  ).size < 2;

/** What the film in this file may be called: first as it stands, then without a number, a size or a version. */
function namesOf(label: string, brand: ReadonlySet<string>): string[] {
  const words = wordsOf(fileOf(label)).filter((word) => !brand.has(word));
  const names: string[] = [];
  for (const some of [words, /^\d+$/.test(words[0] ?? '') ? words.slice(1) : []]) {
    for (let name = some.join(''), before = ''; name && name !== before; ) {
      names.push(name);
      before = name;
      name = name.replace(SAVED_AS, '');
    }
  }
  return names;
}

/** The files of one film, and how well they fit: 0 by its name, 1 by its title, 2 and 3 the same with a number. */
export interface Hit<F> {
  rank: number;
  files: F[];
}

/**
 * Finds the files of each film in `rows` by the name or the public title of the film, whole, without signs,
 * spaces and capitals. Only the files that fit best are given; `strange` are those that fit no film of the
 * seller's whole list. A word that nearly every file carries and no film is named by, such as a brand, does
 * not count.
 */
export function match<F extends { label: string }>(files: F[], rows: Row[], seller: SellerList) {
  const films = rowsOf(seller).map((row) => row.film);
  const titled = films.map((film): [string, string] => [film, seller.titles[film] ?? film]);
  const known = new Map(titled.map(([film, title]) => [wordsOf(title).join(''), { film, by: 1 }]));
  for (const film of films) known.set(wordsOf(film).join(''), { film, by: 0 });

  const named = new Set(titled.flat().flatMap(wordsOf));
  const words = files.map(({ label }) => new Set(wordsOf(fileOf(label))));
  const nearlyAll = (word: string) =>
    words.filter((some) => some.has(word)).length >= Math.max(20, files.length * 0.9);
  const every = new Set(words.flatMap((some) => [...some]));
  const brand = new Set([...every].filter((word) => !named.has(word) && nearlyAll(word)));

  const asked = new Set(rows.map((row) => row.film));
  const hits = new Map<string, Hit<F>>();
  const strange: F[] = [];
  for (const file of files) {
    const names = namesOf(file.label, brand);
    const at = names.findIndex((name) => known.has(name));
    const film = known.get(names[at] ?? '');
    if (!film) strange.push(file);
    if (!film || !asked.has(film.film)) continue;
    const rank = (at > 0 ? 2 : 0) + film.by;
    const best = hits.get(film.film);
    if (!best || rank < best.rank) hits.set(film.film, { rank, files: [file] });
    else if (rank === best.rank) best.files.push(file);
  }
  return { hits, strange };
}
