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
import { SECOND } from './seller-second.data';

export interface SellerList {
  closeAllowed: readonly string[];
  same: Readonly<Record<string, string>>;
  close: Readonly<Record<string, string>>;
}
/** One exercise and the seller's name of its film. */
export interface Row {
  id: string;
  film: string;
  close: boolean;
}

export const SELLERS: Readonly<Record<string, SellerList>> = { first: FIRST, second: SECOND };
export const OUR_NAMES = new Map(EXERCISE_LIST.map((row) => [row.id, row.name]));

/** "push-003, pull-001" as ids. A word that is no id of our list stops the run. */
export function idsFrom(text: string): string[] {
  const ids = [...new Set(text.split(/[\s,]+/).filter(Boolean))];
  const strange = ids.filter((id) => !OUR_NAMES.has(id)).length;
  if (ids.length === 0) throw new Stop('no ids were given');
  if (strange > 0) throw new Stop(`${strange} of these ids are not in our list`);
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
}
export function wanted(seller: SellerList, which: string): Wanted {
  const every = which === 'same' || which === 'all';
  const ids = new Set(every ? OUR_NAMES.keys() : which === 'house' ? houseIds() : idsFrom(which));
  const asked = rowsOf(seller).filter((row) => ids.has(row.id));
  const may = ({ id, close }: Row) =>
    !close || (which !== 'same' && seller.closeAllowed.includes(id));
  const none = [...ids].filter((id) => !asked.some((row) => row.id === id));
  return { rows: asked.filter(may), waiting: asked.filter((row) => !may(row)), none };
}

/** What a file may carry behind the name of its film: a number, a size or a version. */
const SAVED_AS = /(?:(?:version|v)?\d+(?:x\d+|p|k|fps)?|fhd|uhd|hd)$/;
const FEMALE = /^(female|wom[ae]n)$/;
const fileOf = (label: string) => label.split('/').pop() ?? '';
const wordsOf = (text: string) =>
  text
    .toLowerCase()
    .replace(/\.(mp4|mov|m4v)$/, '')
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

/** What the film in this file may be called, the surest first. One with the female figure is another film. */
function namesOf(label: string, brand: ReadonlySet<string> = new Set()): string[] {
  const all = wordsOf(fileOf(label));
  const folders = wordsOf(label.slice(0, label.lastIndexOf('/') + 1));
  const words = all.filter((word) => !FEMALE.test(word));
  const inFolder = folders.some((word) => FEMALE.test(word)) && !folders.includes('male');
  const female = words.length < all.length || inFolder ? ' female' : '';
  const plain = words.filter((word) => !brand.has(word));
  const names: string[] = [];
  for (const some of [words, plain, /^\d+$/.test(plain[0] ?? '') ? plain.slice(1) : []]) {
    for (let name = some.join(''), before = ''; name && name !== before; ) {
      names.push(name + female);
      before = name;
      name = name.replace(SAVED_AS, '');
    }
  }
  return names;
}

/**
 * Finds the files of each film in `rows` by their names, without signs, spaces and capitals; `strange` are
 * those that fit no film of the seller's whole list. Of several files only those that fit best are given.
 * A word that nearly every file carries and no film is named by, such as a brand, does not count.
 */
export function match<F extends { label: string }>(files: F[], rows: Row[], seller: SellerList) {
  const films = rowsOf(seller).map((row) => row.film);
  const known = new Map(films.map((film) => [namesOf(film)[0], film]));
  const named = new Set(films.flatMap(wordsOf));
  const words = files.map(({ label }) => new Set(wordsOf(fileOf(label))));
  const nearlyAll = (word: string) =>
    words.filter((some) => some.has(word)).length >= Math.max(20, files.length * 0.9);
  const every = new Set(words.flatMap((some) => [...some]));
  const brand = new Set([...every].filter((word) => !named.has(word) && nearlyAll(word)));

  const asked = new Set(rows.map((row) => row.film));
  const best = new Map<string, { at: number; files: F[] }>();
  const strange: F[] = [];
  for (const file of files) {
    const names = namesOf(file.label, brand);
    const at = names.findIndex((name) => known.has(name));
    const film = known.get(names[at] ?? '');
    if (film === undefined) strange.push(file);
    if (film === undefined || !asked.has(film)) continue;
    const so = best.get(film);
    if (!so || at < so.at) best.set(film, { at, files: [file] });
    else if (at === so.at) so.files.push(file);
  }
  return { hits: new Map([...best].map(([film, hit]) => [film, hit.files])), strange };
}
